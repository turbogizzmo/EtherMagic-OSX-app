import { useCallback, useEffect, useState } from 'react';
import { api, type Device, type MasterInfo, type FwImage } from '../api';
import { useAction, Confirm, type ConfirmOpts } from './ui';
import { EndpointCard } from './EndpointCard';

function uptime(s?: number): string {
  if (!s) return '—';
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return [d && `${d}d`, h && `${h}h`, `${m}m`].filter(Boolean).join(' ');
}

export function MasterPanel({ device }: { device: Device }) {
  const run = useAction();
  const [info, setInfo] = useState<MasterInfo | null>(null);
  const [raw, setRaw] = useState<unknown>(null);
  const [password, setPassword] = useState('');
  const [authed, setAuthed] = useState(device.authed);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [fw, setFw] = useState<FwImage[]>([]);
  const [region, setRegion] = useState<'na' | 'eu'>('na');
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [settingPw, setSettingPw] = useState(false);
  const [pwDraft, setPwDraft] = useState('');
  const [confirm, setConfirm] = useState<{ opts: ConfirmOpts; action: () => Promise<unknown> } | null>(null);
  const [tuning, setTuning] = useState(false);
  const [tick, setTick] = useState(0);

  const askConfirm = useCallback((opts: ConfirmOpts, action: () => Promise<unknown>) => setConfirm({ opts, action }), []);

  const refresh = useCallback(async () => {
    try {
      const { info, raw } = await api.info(device.ip);
      setInfo(info);
      setRaw(raw);
      setAuthed(true);
      setErr(null);
      setTick((t) => t + 1);
    } catch (e) {
      setErr((e as Error).message);
      if ((e as Error).message.includes('authenticated')) setAuthed(false);
    }
  }, [device.ip]);

  // reset when switching device
  useEffect(() => {
    setInfo(null); setRaw(null); setErr(null); setAuthed(device.authed); setPassword('');
  }, [device.ip]);

  // poll info while authed (faster while tuning)
  useEffect(() => {
    if (!authed) return;
    refresh();
    const t = setInterval(refresh, tuning ? 2000 : 4000);
    return () => clearInterval(t);
  }, [authed, refresh, tuning]);

  useEffect(() => { api.firmware().then((r) => setFw(r.images)).catch(() => {}); }, []);

  const login = async () => {
    setLoading(true);
    try {
      await api.auth(device.ip, password);
      setAuthed(true);
      setPassword('');
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const savePassword = async () => {
    const ok = await run(() => api.setPassword(device.ip, pwDraft), 'Password changed — sign in with the new password');
    if (ok) {
      setSettingPw(false);
      setPwDraft('');
      // token is likely invalidated by the password change; force re-auth to confirm it
      try { await api.logout(device.ip); } catch { /* ignore */ }
      setAuthed(false);
    }
  };

  const doSetup = async () => {
    setLoading(true);
    try {
      await api.setup(device.ip, password);
      setAuthed(true);
      setPassword('');
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  if (!authed) {
    // A factory-default master has no password yet: set one (first-time setup)
    // rather than signing in.
    const isSetup = !!device.isDefaultPassword;
    return (
      <div className="card" style={{ maxWidth: 440, marginTop: 40 }}>
        <h3>{isSetup ? 'Set up ' : 'Sign in to '}{device.hostname || device.ip}</h3>
        {isSetup ? (
          <>
            <p className="muted">This master is on its factory default and has no password set. Choose an admin password to secure it — <strong>write it down</strong>, it can't be recovered if lost.</p>
            <div className="warnbox">First-time setup: the password you enter becomes the master's new admin password.</div>
          </>
        ) : (
          <p className="muted">This master requires authentication. Enter its admin password.</p>
        )}
        <div className="row" style={{ marginTop: 12 }}>
          <input
            type={isSetup ? 'text' : 'password'} value={password}
            placeholder={isSetup ? 'New admin password' : 'Password'}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && password) (isSetup ? doSetup() : login()); }}
            style={{ flex: 1 }} autoFocus
          />
          <button className="primary" disabled={loading || !password} onClick={isSetup ? doSetup : login}>
            {loading ? (isSetup ? 'Setting up…' : 'Signing in…') : isSetup ? 'Set password' : 'Sign in'}
          </button>
        </div>
        {err && <div className="warnbox" style={{ color: 'var(--bad)', borderColor: '#5c2222' }}>{err}</div>}
      </div>
    );
  }

  const cmpVer = (a: string, b: string) => {
    const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
    for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    return 0;
  };
  const latest = (p: string) =>
    fw.filter((f) => f.product === p && f.exists).sort((a, b) => cmpVer(b.version, a.version))[0];
  const switchFw = latest('ethermagic-switch-kernel');
  const bleFw = latest('ethermagic-switch-ble');
  const epFw = latest('ethermagic-endpoint-plc-fw');

  return (
    <div>
      {/* ---- master header ---- */}
      <div className="card">
        <div className="row between">
          <h3 style={{ margin: 0 }}>
            {editingName ? (
              <span className="row" style={{ gap: 6 }}>
                <input value={nameDraft} onChange={(e) => setNameDraft(e.target.value)} />
                <button className="sm primary" onClick={() => run(() => api.setName(device.ip, nameDraft), 'Renamed').then((ok) => { if (ok) { setEditingName(false); refresh(); } })}>Save</button>
                <button className="sm ghost" onClick={() => setEditingName(false)}>Cancel</button>
              </span>
            ) : (
              <>
                {info?.name || device.hostname || 'Master'}
                <span className="sub">{device.ip}</span>
              </>
            )}
          </h3>
          <button className="sm ghost" onClick={() => api.logout(device.ip).then(() => setAuthed(false))}>Sign out</button>
        </div>

        <div className="grid-info" style={{ marginTop: 16 }}>
          <Info k="Model" v={info?.model || device.model} />
          <Info k="Firmware" v={info?.firmware || device.firmware} />
          <Info k="BLE firmware" v={info?.bleFirmware} />
          <Info k="Region" v={info?.region} />
          <Info k="MAC" v={info?.mac || device.wifimac} mono />
          <Info k="Ethernet" v={info?.ethStatus ? `${info.ethStatus}${info.ethSpeed ? ` · ${info.ethSpeed}M` : ''}${info.ethDuplex ? ` ${info.ethDuplex}` : ''}` : undefined} />
          <Info k="Uptime" v={uptime(info?.uptimeSeconds)} />
          <Info k="Endpoints" v={info ? String(info.endpoints.length) : '—'} />
        </div>

        <div className="row" style={{ marginTop: 16, gap: 8 }}>
          <button className="sm" onClick={() => { setNameDraft(info?.name || ''); setEditingName(true); }}>Rename</button>
          <button className="sm" onClick={() => { setPwDraft(''); setSettingPw(true); }}>Set password</button>
          <button className="sm" onClick={() => run(() => api.locate(device.ip), 'Locate blink sent')}>Locate</button>
          <button className="sm" onClick={() => run(() => api.leds(device.ip, true), 'All endpoint LEDs on')}>LEDs on</button>
          <button className="sm" onClick={() => run(() => api.leds(device.ip, false), 'All endpoint LEDs off')}>LEDs off</button>
          <button className="sm" onClick={() => run(() => api.pair(device.ip), 'Pairing window opened')}>Pair</button>
          <button className="sm" onClick={() => askConfirm({ title: 'Reboot master?', body: 'The master and all endpoints will briefly drop offline.', confirmLabel: 'Reboot' }, () => api.reset(device.ip))}>Reboot</button>
          <button className="sm danger" onClick={() => askConfirm({ title: 'Factory reset master?', body: 'Wipes all master configuration and unpairs endpoints.', warn: 'This cannot be undone and will drop the whole PLC network.', confirmWord: 'FACTORY', confirmLabel: 'Factory reset', danger: true }, () => api.factory(device.ip))}>Factory</button>
        </div>

        {settingPw && (
          <div className="card" style={{ margin: '14px 0 0', background: 'var(--panel-2)' }}>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>Set a new master password</div>
            <div className="muted" style={{ fontSize: 12, marginBottom: 10 }}>
              Record this somewhere safe — it's the only credential for this master, and it can't be recovered if lost.
              You'll be signed out and asked to sign back in with the new password to confirm it.
            </div>
            <div className="row" style={{ gap: 8 }}>
              <input
                type="text" value={pwDraft} placeholder="New password"
                onChange={(e) => setPwDraft(e.target.value)} style={{ flex: 1 }} autoFocus
                onKeyDown={(e) => { if (e.key === 'Enter' && pwDraft) savePassword(); }}
              />
              <button className="primary" disabled={!pwDraft} onClick={savePassword}>Set password</button>
              <button className="ghost" onClick={() => setSettingPw(false)}>Cancel</button>
            </div>
          </div>
        )}

        {err && <div className="warnbox" style={{ marginTop: 12 }}>{err}</div>}
      </div>

      {/* ---- endpoints ---- */}
      <div className="card">
        <div className="row between">
          <h3 style={{ margin: 0 }}>Endpoints <span className="sub">powerline-attached devices</span></h3>
          <button className={`sm ${tuning ? 'primary' : ''}`} onClick={() => setTuning((v) => !v)} title="Faster polling + live SNR sparkline for tuning link placement">
            {tuning ? <span className="tuning-toggle"><span className="live" /> Tuning — live SNR</span> : 'Tune links'}
          </button>
        </div>
        <div style={{ height: 14 }} />
        {!info && <div className="muted">Loading…</div>}
        {info?.endpoints.length === 0 && (
          <div className="muted" style={{ lineHeight: 1.6 }}>
            No endpoints paired to this master. If you just factory-reset it, the endpoints were unpaired —
            click <strong>Pair</strong> above to open the pairing window, then press the pair button on each
            endpoint. They’ll appear here (and under “Endpoints seen”) once they rejoin the powerline network.
          </div>
        )}
        {info?.endpoints.map((ep) => (
          <EndpointCard key={ep.mac} ip={device.ip} ep={ep} onChanged={refresh} askConfirm={askConfirm} tick={tick} tuning={tuning} />
        ))}
      </div>

      {/* ---- firmware / support ---- */}
      <div className="card">
        <h3>Firmware &amp; support <span className="sub">served from the local archive</span></h3>
        <div className="warnbox">
          Images are the original Ubiquiti-signed releases from your archive. The device pulls each image from this dashboard and verifies the vendor signature before flashing. Never interrupt power during an upgrade — a failed flash can brick a unit.
        </div>
        <FwRow
          label="Switch (master) firmware"
          current={info?.firmware}
          image={switchFw}
          onUpgrade={() => askConfirm({ title: 'Upgrade switch firmware?', body: `Flashes ${switchFw?.version} to the master.`, warn: 'Do not power off the master during the upgrade.', confirmWord: 'UPGRADE', confirmLabel: 'Flash firmware', danger: true }, () => api.fwUpgrade(device.ip))}
        />
        <FwRow
          label="Switch BLE firmware"
          current={info?.bleFirmware}
          image={bleFw}
          onUpgrade={() => askConfirm({ title: 'Upgrade BLE firmware?', body: `Flashes BLE ${bleFw?.version} to the master.`, confirmWord: 'UPGRADE', confirmLabel: 'Flash BLE', danger: true }, () => api.btUpgrade(device.ip))}
        />
        <FwRow
          label={`All endpoints (PLC + ${region.toUpperCase()} PIB)`}
          current={epFw ? `target ${epFw.version}` : undefined}
          image={epFw}
          extra={
            <select value={region} onChange={(e) => setRegion(e.target.value as 'na' | 'eu')}>
              <option value="na">North America PIB</option>
              <option value="eu">Europe PIB</option>
            </select>
          }
          onUpgrade={() => askConfirm({ title: 'Upgrade all endpoints?', body: `Flashes PLC firmware ${epFw?.version} and the ${region.toUpperCase()} PIB to every paired endpoint.`, warn: 'The PIB sets radio-emission parameters — pick the region that matches where these units operate. A failed flash can brick an endpoint.', confirmWord: 'UPGRADE', confirmLabel: 'Flash all endpoints', danger: true }, () => api.epUpgradeAll(device.ip, region))}
        />
      </div>

      {raw ? (
        <details className="raw">
          <summary className="muted">Raw mstrinfo response</summary>
          <pre>{JSON.stringify(raw, null, 2)}</pre>
        </details>
      ) : null}

      {confirm && (
        <Confirm
          opts={confirm.opts}
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            const { action } = confirm;
            setConfirm(null);
            run(action, 'Command sent').then(refresh);
          }}
        />
      )}
    </div>
  );
}

function Info({ k, v, mono }: { k: string; v?: string; mono?: boolean }) {
  return (
    <div className="kv">
      <div className="k">{k}</div>
      <div className={`v ${mono ? 'mono' : ''}`}>{v || '—'}</div>
    </div>
  );
}

function FwRow({
  label, current, image, onUpgrade, extra,
}: {
  label: string; current?: string; image?: FwImage; onUpgrade: () => void; extra?: React.ReactNode;
}) {
  return (
    <div className="row between" style={{ padding: '10px 0', borderTop: '1px solid var(--border)' }}>
      <div>
        <div style={{ fontWeight: 600 }}>{label}</div>
        <div className="muted" style={{ fontSize: 12 }}>
          {current ? `current: ${current} · ` : ''}
          {image ? `archive: ${image.version}` : 'not in archive'}
        </div>
      </div>
      <div className="row" style={{ gap: 8 }}>
        {extra}
        <button className="sm" disabled={!image} onClick={onUpgrade}>Flash {image?.version ?? ''}</button>
      </div>
    </div>
  );
}
