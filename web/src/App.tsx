import { useEffect, useMemo, useState } from 'react';
import { api, useDevices, KEY_REQUIRED, type Device } from './api';
import { ToastProvider } from './components/ui';
import { MasterPanel } from './components/MasterPanel';

export function App() {
  return (
    <ToastProvider>
      <KeyGate>
        <Dashboard />
      </KeyGate>
    </ToastProvider>
  );
}

/** When opened from another device, the server requires its access key first. */
function KeyGate({ children }: { children: React.ReactNode }) {
  const [needKey, setNeedKey] = useState(false);
  const [key, setKey] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const on = () => setNeedKey(true);
    window.addEventListener(KEY_REQUIRED, on);
    return () => window.removeEventListener(KEY_REQUIRED, on);
  }, []);

  if (!needKey) return <>{children}</>;

  const submit = async () => {
    setBusy(true);
    try {
      await api.login(key);
      location.reload();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="app">
      <header className="topbar"><div className="logo">Ether<span>Magic</span> Dashboard</div></header>
      <div className="card" style={{ maxWidth: 460, margin: '60px auto' }}>
        <h3>Access key required</h3>
        <p className="muted">
          You're opening this dashboard from another device. Enter the access key shown in the server's
          startup log (or the <span className="mono">DASHBOARD_TOKEN</span> it was started with).
        </p>
        <div className="row" style={{ marginTop: 12 }}>
          <input
            type="password" value={key} placeholder="Access key" autoFocus style={{ flex: 1 }}
            onChange={(e) => setKey(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && key && !(e.nativeEvent.isComposing || e.keyCode === 229)) submit(); }}
          />
          <button className="primary" disabled={busy || !key} onClick={submit}>{busy ? 'Checking…' : 'Unlock'}</button>
        </div>
        {err && <div className="warnbox" style={{ color: 'var(--bad)', borderColor: '#5c2222' }}>{err}</div>}
      </div>
    </div>
  );
}

function Dashboard() {
  const devices = useDevices();
  const [selectedMac, setSelectedMac] = useState<string | null>(null);
  const [lan, setLan] = useState('');
  const [manualIp, setManualIp] = useState('');

  useEffect(() => { api.health().then((h) => setLan(h.lan)).catch(() => {}); }, []);

  const masters = useMemo(() => devices.filter((d) => d.isMaster), [devices]);
  const endpoints = useMemo(() => devices.filter((d) => !d.isMaster), [devices]);

  // auto-select first master
  useEffect(() => {
    if (!selectedMac && masters.length) setSelectedMac(masters[0].wifimac ?? masters[0].ip);
  }, [masters, selectedMac]);

  const selected = devices.find((d) => (d.wifimac ?? d.ip) === selectedMac && d.isMaster) ?? null;

  return (
    <div className="app">
      <header className="topbar">
        <div className="logo">Ether<span>Magic</span> Dashboard</div>
        <div className="spacer" />
        {lan && <div className="lan">host LAN: <span className="mono">{lan}</span></div>}
        <button className="sm ghost" onClick={() => api.probe()}>Scan</button>
      </header>

      <div className="layout">
        <aside className="sidebar">
          <h2>Masters ({masters.length})</h2>
          {masters.length === 0 && <div className="muted" style={{ fontSize: 13, marginBottom: 14 }}>No masters found yet. Scanning…</div>}
          {masters.map((d) => (
            <DeviceRow key={d.wifimac ?? d.ip} d={d} active={(d.wifimac ?? d.ip) === selectedMac} onClick={() => setSelectedMac(d.wifimac ?? d.ip)} />
          ))}

          <h2 style={{ marginTop: 20 }}>Endpoints seen ({endpoints.length})</h2>
          {endpoints.map((d) => <DeviceRow key={d.wifimac ?? d.ip} d={d} />)}

          <h2 style={{ marginTop: 20 }}>Add by IP</h2>
          <div className="row" style={{ gap: 6 }}>
            <input placeholder="192.168.1.20" value={manualIp} onChange={(e) => setManualIp(e.target.value)} style={{ flex: 1 }} />
            <button className="sm" onClick={() => { if (manualIp) api.addManual(manualIp.trim()).then(() => setManualIp('')).catch((e) => alert((e as Error).message)); }}>Add</button>
          </div>
          <div className="muted" style={{ fontSize: 11, marginTop: 8 }}>Use this for a master on another subnet that discovery can’t reach.</div>
        </aside>

        <main className="content">
          {selected ? (
            <MasterPanel key={selected.ip} device={selected} />
          ) : (
            <div className="empty">
              <div>
                <div style={{ fontSize: 44, marginBottom: 10 }}>📡</div>
                <div>Select a master to monitor and control it.</div>
                <div className="muted" style={{ marginTop: 6 }}>Masters announce themselves over UDP discovery, or add one by IP.</div>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

function DeviceRow({ d, active, onClick }: { d: Device; active?: boolean; onClick?: () => void }) {
  return (
    <div className={`device ${active ? 'active' : ''}`} onClick={onClick} style={{ cursor: onClick ? 'pointer' : 'default' }}>
      <span className={`dot ${d.isMaster ? 'master' : 'endpoint'}`} />
      <div className="meta">
        <div className="name">{d.hostname || d.model || d.ip}</div>
        <div className="sub mono">{d.ip}{d.firmware ? ` · ${d.firmware}` : ''}</div>
      </div>
      {d.isMaster && d.online === false && <span className="badge">offline</span>}
      {d.isMaster && d.online !== false && d.authed && <span className="badge authed">online</span>}
      {d.isMaster && d.online !== false && !d.authed && <span className="badge">sign in</span>}
      {d.isMaster && d.isDefaultPassword && <span className="badge default-pw">default pw</span>}
    </div>
  );
}
