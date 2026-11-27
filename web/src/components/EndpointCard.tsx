import { useEffect, useState } from 'react';
import { api, type Endpoint, type EndpointLabel, type Labels, type LanDevice } from '../api';
import { useAction, type ConfirmOpts } from './ui';
import { endpointNotes, fwStatus, FW_LABEL } from '../health';

export function uptime(s?: number): string {
  if (!s) return '—';
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return [d && `${d}d`, h && `${h}h`, `${m}m`].filter(Boolean).join(' ');
}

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
  region,
  regionNote,
  latestFw,
  label,
  lanDevices,
  onLabels,
  detected,
}: {
  ip: string;
  ep: Endpoint;
  onChanged: () => void;
  askConfirm: (opts: ConfirmOpts, action: () => Promise<unknown>) => void;
  tick?: number;
  tuning?: boolean;
  /** PIB region chosen in the master panel (defaults to what the master reports) */
  region: 'na' | 'eu';
  regionNote: string;
  /** newest endpoint PLC firmware in the archive, for the up-to-date badge */
  latestFw?: string;
  /** the user's note on what is plugged into this adapter */
  label?: EndpointLabel;
  lanDevices: LanDevice[];
  onLabels: (l: Labels) => void;
  /** MAC the adapter's own chip reports behind it, when the powerline helper is installed */
  detected?: string;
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
  const [editingLabel, setEditingLabel] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');
  const [macDraft, setMacDraft] = useState('');
  // live address of the device the user linked to this adapter, if it's on the network right now
  const linked = label?.deviceMac ? lanDevices.find((d) => d.mac === label.deviceMac) : undefined;
  const saveLabel = async () => {
    let saved: Labels | null = null;
    const ok = await run(async () => { saved = (await api.setLabel(ep.mac, { note: noteDraft, deviceMac: macDraft })).labels; }, 'Saved');
    if (ok && saved) { onLabels(saved); setEditingLabel(false); }
  };
  const fw = fwStatus(ep.firmware, latestFw);
  const notes = endpointNotes(ep);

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
          {ep.online === false && <span className="pill warn">no powerline link</span>}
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
          <div className="muted" style={{ fontSize: 11, marginTop: 6 }}>
            PLC fw {ep.firmware || '—'}
            {fw && <span className={`pill ${fw === 'current' ? 'on' : 'warn'}`} style={{ marginLeft: 6, fontSize: 10 }}>{FW_LABEL[fw]}</span>}
          </div>
        </div>
        <div className="kv">
          <div className="k">PoE output {ep.poeVolts !== undefined && <span className="muted">· {ep.poeVolts}V</span>}</div>
          <div className="poe-seg" style={{ marginTop: 4 }}>
            {[0, 1, 2].map((v) => (
              <button
                key={v}
                className={ep.poe === v ? 'on' : ''}
                onClick={() => {
                  if (ep.poe === v) return; // already in this state
                  askConfirm(
                    {
                      title: `Set PoE to ${POE_LABEL[v]} on ${ep.name || ep.mac}?`,
                      body: `Currently ${POE_LABEL[ep.poe ?? 0] ?? 'unknown'}. This changes the power on the endpoint's Ethernet port immediately.`,
                      warn: v === 0
                        ? 'Whatever is powered from this port will lose power.'
                        : `Make sure the attached device is rated for ${POE_LABEL[v]} PoE — the wrong voltage can damage it.`,
                      confirmLabel: v === 0 ? 'Turn PoE off' : `Set ${POE_LABEL[v]}`,
                      danger: true,
                    },
                    () => api.epPoe(ip, ep.mac, v),
                  );
                }}
              >
                {POE_LABEL[v]}
              </button>
            ))}
          </div>
          {ep.fwUpgrading && <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>firmware upgrading…</div>}
        </div>
      </div>

      <div className="plugged">
        <span className="k">Plugged in</span>
        {editingLabel ? (
          <span className="row" style={{ gap: 6 }}>
            <input value={noteDraft} placeholder="e.g. Driveway camera" maxLength={80} onChange={(e) => setNoteDraft(e.target.value)} style={{ width: 200 }} autoFocus />
            <select value={macDraft} onChange={(e) => setMacDraft(e.target.value)}>
              <option value="">no device linked</option>
              {macDraft && !lanDevices.some((d) => d.mac === macDraft) && <option value={macDraft}>{macDraft} (not on network now)</option>}
              {lanDevices.filter((d) => !d.self).map((d) => (
                <option key={d.mac} value={d.mac}>{d.ip} · {d.mac}{d.name ? ` · ${d.name}` : ''}</option>
              ))}
            </select>
            <button className="sm primary" onClick={saveLabel}>Save</button>
            <button className="sm ghost" onClick={() => setEditingLabel(false)}>Cancel</button>
          </span>
        ) : (
          <>
            {label?.note && <strong>{label.note}</strong>}
            {label?.deviceMac && (
              <span className="mono">
                {linked ? `${linked.ip} · ` : ''}{label.deviceMac}{linked?.name ? ` · ${linked.name}` : ''}
              </span>
            )}
            {label?.deviceMac && !linked && <span className="muted">not seen on the network right now</span>}
            {!label?.deviceMac && detected && (() => {
              const d = lanDevices.find((x) => x.mac === detected);
              return <span className="mono">chip reports {d ? `${d.ip} · ` : ''}{detected}{d?.name ? ` · ${d.name}` : ''}</span>;
            })()}
            {!label && !detected && <span className="muted">not recorded — the adapter doesn't report it</span>}
            <button className="sm ghost" onClick={() => { setNoteDraft(label?.note ?? ''); setMacDraft(label?.deviceMac ?? ''); setEditingLabel(true); }}>Edit</button>
          </>
        )}
      </div>

      <div className="ep-details">
        {/* This firmware often leaves these two blank/zero; only show them when populated. */}
        {ep.attachedMac && <span>Attached device: <span className="mono">{ep.attachedMac.toUpperCase()}</span></span>}
        {!!ep.totalPackets && <span>Packets: {ep.totalPackets.toLocaleString()}</span>}
        {ep.bleVersion && <span>BLE fw {ep.bleVersion}</span>}
        {!!ep.uptimeSeconds && <span>Up {uptime(ep.uptimeSeconds)}</span>}
        {ep.hwVer && <span className="mono">{ep.hwVer}</span>}
      </div>

      {notes.map((n) => <div key={n.text} className={`note ${n.level}`}>{n.level === 'warn' ? '⚠ ' : ''}{n.text}</div>)}

      <div className="row" style={{ marginTop: 14, gap: 8 }}>
        <button className="sm" onClick={() => { setName(ep.name ?? ''); setEditing(true); }}>Rename</button>
        <button className="sm" onClick={() => run(() => api.epLocate(ip, ep.mac), 'Locate blink sent')}>Locate</button>
        <button
          className="sm"
          onClick={() =>
            askConfirm(
              {
                title: `Reboot ${ep.name || ep.mac}?`,
                body: 'The endpoint drops off the powerline network while it restarts.',
                warn: (ep.poeVolts ?? 0) > 0 ? 'Anything powered from its PoE port may lose power during the restart.' : undefined,
                confirmLabel: 'Reboot',
              },
              () => api.epReset(ip, ep.mac),
            )
          }
        >
          Reboot
        </button>
        <button
          className="sm"
          onClick={() =>
            askConfirm(
              {
                title: `Upgrade ${ep.name || ep.mac}?`,
                body: `Flashes the latest archived endpoint PLC firmware and the ${region.toUpperCase()} PIB. The endpoint pulls the image from this dashboard.`,
                warn: `${regionNote} The PIB region must match where this unit operates. A failed powerline flash can brick an endpoint — do not interrupt power during the upgrade.`,
                confirmWord: 'UPGRADE',
                confirmLabel: 'Flash endpoint',
                danger: true,
              },
              () => api.epUpgrade(ip, ep.mac, region),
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
