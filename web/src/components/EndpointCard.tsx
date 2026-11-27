import { useEffect, useState } from 'react';
import { api, type Endpoint } from '../api';
import { useAction, type ConfirmOpts } from './ui';

const POE_LABEL: Record<number, string> = { 0: 'Off', 1: '24V', 2: '48V' };

/** Tiny inline SNR sparkline (dB), scaled 0–30. */
function Spark({ data }: { data: number[] }) {
  if (data.length < 2) return <div className="muted" style={{ fontSize: 11 }}>collecting samples…</div>;
  const W = 100, H = 34, max = 30;
  const pts = data.map((v, i) => {
    const x = (i / (data.length - 1)) * W;
    const y = H - Math.min(1, Math.max(0, v / max)) * H;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const last = data[data.length - 1];
  const q = last >= 25 ? 'Excellent' : last >= 15 ? 'Good' : last >= 10 ? 'Fair' : 'Poor';
  return (
    <svg className="spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
      {[10, 15, 25].map((g) => (
        <line key={g} x1="0" x2={W} y1={H - (g / max) * H} y2={H - (g / max) * H} stroke="var(--border)" strokeWidth="0.5" />
      ))}
      <polyline points={pts.join(' ')} fill="none" className={`bar-${q}`} stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export function EndpointCard({
  ip,
  ep,
  onChanged,
  askConfirm,
  tick,
  tuning,
}: {
  ip: string;
  ep: Endpoint;
  onChanged: () => void;
  askConfirm: (opts: ConfirmOpts, action: () => Promise<unknown>) => void;
  tick?: number;
  tuning?: boolean;
}) {
  const run = useAction();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(ep.name ?? '');
  const [snrHist, setSnrHist] = useState<number[]>([]);

  // Record one SNR sample per refresh tick (even when the value is unchanged).
  useEffect(() => {
    if (ep.snr === undefined) return;
    setSnrHist((h) => [...h.slice(-59), ep.snr as number]);
  }, [tick]);

  const tx = ep.linkTx ?? 0;
  const rx = ep.linkRx ?? 0;
  const q = ep.linkQuality || (tx || rx ? 'Poor' : '');
  const pct = (v: number) => Math.min(100, Math.round((v / 600) * 100));

  return (
    <div className="endpoint">
      <div className="top row between">
        <div className="row" style={{ gap: 10 }}>
          <span className={`dot ${ep.online ? 'master' : 'endpoint'}`} style={{ width: 9, height: 9, borderRadius: '50%' }} />
          {editing ? (
            <span className="row" style={{ gap: 6 }}>
              <input value={name} onChange={(e) => setName(e.target.value)} />
              <button
                className="sm primary"
                onClick={() =>
                  run(() => api.epName(ip, ep.mac, name), 'Endpoint renamed').then((ok) => {
                    if (ok) { setEditing(false); onChanged(); }
                  })
                }
              >
                Save
              </button>
              <button className="sm ghost" onClick={() => setEditing(false)}>Cancel</button>
            </span>
          ) : (
            <strong>{ep.name || 'Unnamed endpoint'}</strong>
          )}
          <span className={`pill ${ep.paired ? 'on' : 'off'}`}>{ep.paired ? 'paired' : 'unpaired'}</span>
        </div>
        <span className="mac">{ep.mac}</span>
      </div>

      <div className="grid-info" style={{ marginTop: 14 }}>
        <div className="kv" style={{ gridColumn: tuning ? 'span 2' : undefined }}>
          <div className="k">PLC link</div>
          <div className={`v q-${q}`}>
            {q || '—'}
            {ep.snr !== undefined && <span className="muted" style={{ fontSize: 12, fontWeight: 400 }}> · SNR {ep.snr} dB</span>}
          </div>
          <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
            {tx}↑ / {rx}↓ Mbps{ep.txSnr !== undefined && ` · SNR ${ep.txSnr}/${ep.rxSnr} dB`}
          </div>
          <div className="link-bar" style={{ marginTop: 6 }}>
            <div className={`bar-${q}`} style={{ width: `${pct(Math.min(tx, rx))}%` }} />
          </div>
          {tuning && <div className="spark-wrap"><Spark data={snrHist} /></div>}
        </div>
        <div className="kv">
          <div className="k">Ethernet</div>
          <div className="v">
            <span className={`pill ${ep.ethStatus === 'On' ? 'on' : 'off'}`}>{ep.ethStatus || '—'}</span>
            {ep.ethStatus === 'On' && <span className="muted" style={{ fontSize: 12, marginLeft: 6 }}>{ep.ethSpeed}M {ep.ethDuplex}</span>}
          </div>
          <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>PLC fw {ep.firmware || '—'}</div>
        </div>
        <div className="kv">
          <div className="k">PoE output {ep.poeVolts !== undefined && <span className="muted">· {ep.poeVolts}V</span>}</div>
          <div className="poe-seg" style={{ marginTop: 4 }}>
            {[0, 1, 2].map((v) => (
              <button
                key={v}
                className={ep.poe === v ? 'on' : ''}
                onClick={() => run(() => api.epPoe(ip, ep.mac, v), `PoE set to ${POE_LABEL[v]}`).then(onChanged)}
              >
                {POE_LABEL[v]}
              </button>
            ))}
          </div>
          {ep.fwUpgrading && <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>firmware upgrading…</div>}
        </div>
      </div>

      <div className="row" style={{ marginTop: 14, gap: 8 }}>
        <button className="sm" onClick={() => setEditing(true)}>Rename</button>
        <button className="sm" onClick={() => run(() => api.epLocate(ip, ep.mac), 'Locate blink sent')}>Locate</button>
        <button className="sm" onClick={() => run(() => api.epReset(ip, ep.mac), 'Reboot sent')}>Reboot</button>
        <button
          className="sm"
          onClick={() =>
            askConfirm(
              {
                title: `Upgrade ${ep.name || ep.mac}?`,
                body: 'Flashes the latest archived endpoint PLC firmware and regional PIB. The endpoint pulls the image from this dashboard.',
                warn: 'A failed powerline flash can brick an endpoint. Do not interrupt power during the upgrade.',
                confirmWord: 'UPGRADE',
                confirmLabel: 'Flash endpoint',
                danger: true,
              },
              () => api.epUpgrade(ip, ep.mac, 'na'),
            )
          }
        >
          Upgrade
        </button>
        <button
          className="sm danger"
          onClick={() =>
            askConfirm(
              {
                title: `Factory reset ${ep.name || ep.mac}?`,
                body: 'Unpairs the endpoint and clears its configuration. You will need to re-pair it afterward.',
                warn: 'This cannot be undone.',
                confirmWord: 'FACTORY',
                confirmLabel: 'Factory reset',
                danger: true,
              },
              () => api.epFactory(ip, ep.mac),
            )
          }
        >
          Factory
        </button>
      </div>
    </div>
  );
}
