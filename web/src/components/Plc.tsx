import { type Endpoint, type LanDevice, type PlcCounters, type PlcData } from '../api';

/** Block error rate: the recent figure when there was enough traffic, else since the counters started. */
function ErrCell({ c }: { c?: PlcCounters }) {
  if (!c) return <span className="muted">—</span>;
  const recent = c.recentErrPct !== undefined;
  const pct = recent ? c.recentErrPct! : c.errPct;
  return (
    <span title={`${c.fail.toLocaleString()} of ${(c.pass + c.fail).toLocaleString()} blocks failed since the chip's counters started`}>
      {pct >= 10 && <span className="tile-flag">⚠ </span>}
      {pct}% <span className="muted">{recent ? 'recent' : 'overall'}</span>
    </span>
  );
}

const REASON: Record<string, string> = {
  disabled: 'Direct chip readings are turned off (PLC_HELPER=0).',
  'not-installed': 'The read-only powerline helper is not installed on this computer.',
  'not-permitted': 'The helper is installed but this account is not allowed to run it without a password.',
  'no-answer': 'No powerline chip answered.',
};

export function PlcCard({
  plc, endpoints, lan,
}: {
  plc: PlcData | null; endpoints: Endpoint[]; lan: LanDevice[];
}) {
  const nameOf = (mac: string, local: boolean) =>
    endpoints.find((e) => e.mac.toUpperCase() === mac)?.name ?? (local ? 'Master' : mac);
  return (
    <div className="card">
      <h3>
        Powerline chips
        <span className="sub">read directly from the adapters' chips{plc?.available ? ` over ${plc.iface}` : ''}</span>
      </h3>
      {!plc && <div className="muted">Loading…</div>}
      {plc && !plc.available && (
        <div className="muted" style={{ lineHeight: 1.6 }}>
          {REASON[plc.reason]}{plc.detail ? ` (${plc.detail})` : ''}
          {plc.reason !== 'disabled' && (
            <> These readings need admin rights; see <span className="mono">tools/plc-helper/install.sh</span> in the project for the one-time setup.</>
          )}
        </div>
      )}
      {plc?.available && (
        <>
          <table className="htable">
            <thead>
              <tr>
                <th>Adapter</th><th>Role</th><th>Chip MAC</th><th>Device behind it</th>
                <th>Rate ↑ / ↓</th><th>Blocks lost sending</th><th>Blocks lost receiving</th>
              </tr>
            </thead>
            <tbody>
              {plc.stations.map((s) => {
                const dev = s.bridged ? lan.find((d) => d.mac === s.bridged) : undefined;
                return (
                  <tr key={s.mac}>
                    <td>{nameOf(s.mac, s.local)}</td>
                    <td>{s.role === 'CCO' ? 'Coordinator' : 'Station'}</td>
                    <td className="mono">{s.mac}</td>
                    <td>
                      {!s.bridged && <span className="muted">—</span>}
                      {s.bridged && s.bridgedIsOwn && <span className="muted">none reported (its own address)</span>}
                      {s.bridged && !s.bridgedIsOwn && (
                        <span className="mono">{dev ? `${dev.ip} · ` : ''}{s.bridged}{dev?.self ? ' (this computer)' : dev?.name ? ` · ${dev.name}` : ''}</span>
                      )}
                    </td>
                    <td>{s.txMbps !== undefined ? `${s.txMbps} / ${s.rxMbps} Mbps` : <span className="muted">—</span>}</td>
                    <td><ErrCell c={s.tx} /></td>
                    <td><ErrCell c={s.rx} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="muted" style={{ fontSize: 12, marginTop: 10, lineHeight: 1.5 }}>
            Blocks lost are data blocks that failed and had to be resent on the link between the coordinator and each adapter;
            10% or more is flagged. Each chip reports only one address behind it, so an adapter with a device attached can
            still show its own.
          </div>
        </>
      )}
    </div>
  );
}
