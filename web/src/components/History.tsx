import { useEffect, useMemo, useState } from 'react';
import { api, type DashEvent, type HistoryData, type HistoryPoint } from '../api';

// Two series, fixed order and colors (validated for the dark surface, colorblind-safe).
const SERIES = [
  { label: 'Transmit ↑', color: '#3987e5' },
  { label: 'Receive ↓', color: '#d95926' },
] as const;

const METRICS = {
  snr: { label: 'Signal (SNR)', unit: 'dB', idx: [3, 4] as const, floor: 30 },
  rate: { label: 'Link rate', unit: 'Mbps', idx: [1, 2] as const, floor: 100 },
};
type MetricKey = keyof typeof METRICS;

const RANGES: [number, string][] = [[1, '1h'], [6, '6h'], [24, '24h'], [168, '7d'], [720, '30d']];

/** Round a maximum up to a clean axis with ~4 steps. */
function niceAxis(max: number): { max: number; ticks: number[] } {
  const raw = max / 4;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? 10 * pow;
  const top = step * Math.ceil(max / step);
  const ticks: number[] = [];
  for (let v = 0; v <= top + 1e-9; v += step) ticks.push(Math.round(v * 100) / 100);
  return { max: top, ticks };
}

const fmtTime = (t: number, hours: number) =>
  hours <= 24
    ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' });
const fmtFull = (t: number) =>
  new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const fmtVal = (v: number | null | undefined) => (v === null || v === undefined ? '—' : String(Math.round(v * 10) / 10));

function LineKey({ color }: { color: string }) {
  return <span className="line-key" style={{ background: color }} />;
}

function Chart({
  points, idx, axis, from, to, bucketMs, hours, unit,
}: {
  points: HistoryPoint[]; idx: readonly [number, number]; axis: { max: number; ticks: number[] };
  from: number; to: number; bucketMs: number; hours: number; unit: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 1000, H = 100;
  const x = (t: number) => ((t - from) / (to - from)) * W;
  const y = (v: number) => H - (v / axis.max) * H;

  // One path per series; the line breaks where readings are missing.
  const paths = idx.map((col) => {
    let d = '';
    let prevT: number | null = null;
    let runLen = 0;
    let last = '';
    for (const p of points) {
      const v = p[col] as number | null;
      if (v === null) { prevT = null; continue; }
      const pt = `${x(p[0]).toFixed(1)} ${y(v).toFixed(1)}`;
      if (prevT === null || p[0] - prevT > bucketMs * 1.5) {
        if (runLen === 1) d += `L${last}`; // a lone reading still draws as a dot
        d += `M${pt}`;
        runLen = 1;
      } else {
        d += `L${pt}`;
        runLen++;
      }
      last = pt;
      prevT = p[0];
    }
    if (runLen === 1) d += `L${last}`;
    return d;
  });

  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!points.length) return;
    const r = e.currentTarget.getBoundingClientRect();
    const t = from + ((e.clientX - r.left) / r.width) * (to - from);
    let best = 0;
    for (let i = 1; i < points.length; i++) if (Math.abs(points[i][0] - t) < Math.abs(points[best][0] - t)) best = i;
    setHover(best);
  };

  const hp = hover !== null ? points[hover] : null;
  const hx = hp ? ((hp[0] - from) / (to - from)) * 100 : 0;

  return (
    <div className="hchart">
      <div className="hchart-y">
        {axis.ticks.map((t) => (
          <span key={t} style={{ top: `${100 - (t / axis.max) * 100}%` }}>{t}</span>
        ))}
      </div>
      <div className="hchart-plot" onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
          {axis.ticks.map((t) => (
            <line key={t} x1="0" x2={W} y1={y(t)} y2={y(t)} stroke="var(--border)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
          ))}
          {paths.map((d, i) => (
            <path key={i} d={d} fill="none" stroke={SERIES[i].color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          ))}
        </svg>
        {hp && (
          <>
            <div className="hchart-hair" style={{ left: `${hx}%` }} />
            {idx.map((col, i) => {
              const v = hp[col] as number | null;
              return v === null ? null : (
                <span key={i} className="hchart-dot" style={{ left: `${hx}%`, top: `${100 - (v / axis.max) * 100}%`, background: SERIES[i].color }} />
              );
            })}
            <div className="hchart-tip" style={hx > 55 ? { right: `${100 - hx}%`, marginRight: 10 } : { left: `${hx}%`, marginLeft: 10 }}>
              <div className="muted">{fmtFull(hp[0])}</div>
              {idx.map((col, i) => (
                <div key={i} className="hchart-tip-row">
                  <LineKey color={SERIES[i].color} />
                  <strong>{fmtVal(hp[col] as number | null)} {unit}</strong>
                  <span className="muted">{SERIES[i].label}</span>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
      <div className="hchart-x">
        <span>{fmtTime(from, hours)}</span>
        <span>{fmtTime((from + to) / 2, hours)}</span>
        <span>{fmtTime(to, hours)}</span>
      </div>
    </div>
  );
}

function stats(points: HistoryPoint[], col: number) {
  const vals = points.map((p) => p[col] as number | null).filter((v): v is number => v !== null);
  if (!vals.length) return null;
  return {
    latest: vals[vals.length - 1],
    min: Math.min(...vals),
    max: Math.max(...vals),
    avg: vals.reduce((a, b) => a + b, 0) / vals.length,
  };
}

export function HistoryCard({ ip }: { ip: string }) {
  const [hours, setHours] = useState(24);
  const [metric, setMetric] = useState<MetricKey>('snr');
  const [data, setData] = useState<HistoryData | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const load = () =>
      api.history(ip, hours)
        .then((d) => { if (live) { setData(d); setErr(null); } })
        .catch((e) => { if (live) setErr((e as Error).message); });
    load();
    const t = setInterval(load, 60_000);
    return () => { live = false; clearInterval(t); };
  }, [ip, hours]);

  const m = METRICS[metric];
  // One shared scale across endpoints, so the small multiples compare directly.
  const axis = useMemo(() => {
    let max = m.floor;
    for (const e of data?.endpoints ?? []) for (const p of e.points) for (const c of m.idx) max = Math.max(max, (p[c] as number | null) ?? 0);
    return niceAxis(max);
  }, [data, m]);

  const shown = data && data.hours === hours ? data : null;

  return (
    <div className="card">
      <div className="row between">
        <h3 style={{ margin: 0 }}>Link history <span className="sub">one reading a minute while the server runs</span></h3>
        <div className="row" style={{ gap: 8 }}>
          <div className="poe-seg">
            {(Object.keys(METRICS) as MetricKey[]).map((k) => (
              <button key={k} className={metric === k ? 'on' : ''} onClick={() => setMetric(k)}>{METRICS[k].label}</button>
            ))}
          </div>
          <div className="poe-seg">
            {RANGES.map(([h, label]) => (
              <button key={h} className={hours === h ? 'on' : ''} onClick={() => setHours(h)}>{label}</button>
            ))}
          </div>
        </div>
      </div>

      <div className="hlegend">
        {SERIES.map((s) => <span key={s.label}><LineKey color={s.color} /> {s.label}</span>)}
        <span className="muted">{m.label}, {m.unit}{shown && shown.bucketMs > 60_000 ? ` · averaged per ${Math.round(shown.bucketMs / 60_000)} min` : ''}</span>
      </div>

      {err && <div className="note warn">{err}</div>}
      {!shown && !err && <div className="muted">Loading…</div>}
      {shown && !shown.enabled && <div className="muted">History recording is turned off (the server was started with HISTORY=0).</div>}
      {shown && shown.enabled && shown.endpoints.length === 0 && (
        <div className="muted" style={{ lineHeight: 1.6 }}>
          No readings in this range yet. The server records one reading every {Math.round(shown.intervalSeconds)} seconds
          while it is running and signed in to this master, and keeps {shown.retentionDays} days.
        </div>
      )}

      {shown && shown.endpoints.length > 0 && (
        <>
          <div className="hgrid">
            {shown.endpoints.map((e) => {
              const latest = e.points[e.points.length - 1];
              return (
                <div key={e.mac} className="hcell">
                  <div className="hcell-head">
                    <strong>{e.name || e.mac}</strong>
                    <span className="hcell-now">
                      {m.idx.map((c, i) => (
                        <span key={i}><LineKey color={SERIES[i].color} /> {fmtVal(latest?.[c] as number | null)}</span>
                      ))}
                      <span className="muted">{m.unit} now</span>
                    </span>
                  </div>
                  <Chart points={e.points} idx={m.idx} axis={axis} from={shown.from} to={shown.to} bucketMs={shown.bucketMs} hours={hours} unit={m.unit} />
                </div>
              );
            })}
          </div>

          <details className="raw">
            <summary className="muted">Table view</summary>
            <table className="htable">
              <thead>
                <tr><th>Endpoint</th><th>Series</th><th>Latest</th><th>Min</th><th>Average</th><th>Max</th></tr>
              </thead>
              <tbody>
                {shown.endpoints.flatMap((e) =>
                  m.idx.map((c, i) => {
                    const s = stats(e.points, c);
                    return (
                      <tr key={e.mac + i}>
                        <td>{i === 0 ? e.name || e.mac : ''}</td>
                        <td><LineKey color={SERIES[i].color} /> {SERIES[i].label}</td>
                        <td>{fmtVal(s?.latest)} {m.unit}</td>
                        <td>{fmtVal(s?.min)}</td>
                        <td>{fmtVal(s?.avg)}</td>
                        <td>{fmtVal(s?.max)}</td>
                      </tr>
                    );
                  }),
                )}
              </tbody>
            </table>
          </details>
        </>
      )}
    </div>
  );
}

export function EventLog({ ip }: { ip: string }) {
  const [events, setEvents] = useState<DashEvent[] | null>(null);
  const [enabled, setEnabled] = useState(true);

  useEffect(() => {
    let live = true;
    const load = () =>
      api.events(ip)
        .then((r) => { if (live) { setEvents(r.events); setEnabled(r.enabled); } })
        .catch(() => {});
    load();
    const t = setInterval(load, 30_000);
    return () => { live = false; clearInterval(t); };
  }, [ip]);

  return (
    <div className="card">
      <h3>Events <span className="sub">reboots, endpoints joining or leaving, PoE, firmware and link changes</span></h3>
      {!events && <div className="muted">Loading…</div>}
      {events && events.length === 0 && (
        <div className="muted">
          {enabled
            ? 'Nothing recorded yet. Changes are detected once a minute while the server is running.'
            : 'Event recording is turned off (the server was started with HISTORY=0).'}
        </div>
      )}
      {events && events.length > 0 && (
        <div className="events">
          {events.map((e, i) => (
            <div key={e.t + ':' + i} className="event">
              <span className="muted mono">{fmtFull(e.t)}</span>
              <span>{e.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
