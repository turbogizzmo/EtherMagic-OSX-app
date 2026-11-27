import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Device, type MasterInfo, type FwImage, type InferredNetwork, type Condition, type LanData, type Labels, type PlcData } from '../api';
import { PlcCard } from './Plc';
import { HistoryCard, EventLog } from './History';
import { useAction, Confirm, type ConfirmOpts } from './ui';
import { EndpointCard, uptime } from './EndpointCard';
import { cmpVer, fwStatus, masterNotes, endpointNotes, FW_LABEL, type FwStatus } from '../health';

export function MasterPanel({ device }: { device: Device }) {
  const run = useAction();
  const [info, setInfo] = useState<MasterInfo | null>(null);
  const [raw, setRaw] = useState<unknown>(null);
  const [network, setNetwork] = useState<InferredNetwork | null>(null);
  const [condition, setCondition] = useState<Condition | null>(null);
  const [lan, setLan] = useState<LanData | null>(null);
  const [labels, setLabels] = useState<Labels>({});
  const [plc, setPlc] = useState<PlcData | null>(null);
  const [password, setPassword] = useState('');
  const [authed, setAuthed] = useState(device.authed);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [fw, setFw] = useState<FwImage[]>([]);
  // PIB region: follow what the master reports (plc_zone) unless the user overrides it.
  const [regionOverride, setRegionOverride] = useState<'na' | 'eu' | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [settingPw, setSettingPw] = useState(false);
  const [pwDraft, setPwDraft] = useState('');
  const [confirm, setConfirm] = useState<{ opts: ConfirmOpts; action: () => Promise<unknown> } | null>(null);
  const [tuning, setTuning] = useState(false);
  const [tick, setTick] = useState(0);

  const askConfirm = useCallback((opts: ConfirmOpts, action: () => Promise<unknown>) => setConfirm({ opts, action }), []);

  // One info request at a time: a slow or offline master must not let polls pile up
  // (each can take ~25s) or let an older reply overwrite a newer one.
  const inFlight = useRef(false);
  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const { info, raw, network, condition } = await api.info(device.ip);
      setCondition(condition ?? null);
      setInfo(info);
      setRaw(raw);
      setNetwork(network ?? null);
      setAuthed(true);
      setErr(null);
      setTick((t) => t + 1);
    } catch (e) {
      setErr((e as Error).message);
      if ((e as Error).message.includes('authenticated')) setAuthed(false);
    } finally {
      inFlight.current = false;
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

  // addresses this computer knows (to show an IP beside a MAC) + "what's plugged in" labels
  useEffect(() => {
    if (!authed) return;
    let live = true;
    const load = () => {
      api.lan(device.ip).then((d) => { if (live) setLan(d); }).catch(() => {});
      api.labels().then((l) => { if (live) setLabels(l); }).catch(() => {});
    };
    load();
    const t = setInterval(load, 60_000);
    return () => { live = false; clearInterval(t); };
  }, [authed, device.ip]);

  // direct chip readings (every 30s; the server caches and no-ops without the helper)
  useEffect(() => {
    if (!authed) return;
    let live = true;
    const load = () => api.plc(device.ip).then((d) => { if (live) setPlc(d); }).catch(() => {});
    load();
    const t = setInterval(load, 30_000);
    return () => { live = false; clearInterval(t); };
  }, [authed, device.ip]);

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
    const ok = await run(() => api.setPassword(device.ip, pwDraft), 'Password set — SSH is enabled on the master; sign in again to confirm');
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

  const reported = info?.region?.trim().toLowerCase();
  const detectedRegion: 'na' | 'eu' | null = reported === 'eu' ? 'eu' : reported === 'na' ? 'na' : null;
  const region: 'na' | 'eu' = regionOverride ?? detectedRegion ?? 'na';
  const regionNote = detectedRegion
    ? detectedRegion === region
      ? `The master reports region ${detectedRegion.toUpperCase()}.`
      : `The master reports region ${detectedRegion.toUpperCase()}, but ${region.toUpperCase()} is selected.`
    : 'The master did not report its region — make sure the selected one is right.';

  const latest = (p: string) =>
    fw.filter((f) => f.product === p && f.exists).sort((a, b) => cmpVer(b.version, a.version))[0];
  const switchFw = latest('ethermagic-switch-kernel');
  const bleFw = latest('ethermagic-switch-ble');
  const epFw = latest('ethermagic-endpoint-plc-fw');

  // How many endpoints are behind the archived PLC firmware.
  const eps = info?.endpoints ?? [];
  const epBehind = eps.filter((e) => fwStatus(e.firmware, epFw?.version) === 'behind').length;
  const epSummary = !epFw || eps.length === 0
    ? undefined
    : epBehind === 0 ? `all ${eps.length} up to date` : `${epBehind} of ${eps.length} behind`;
  const notes = masterNotes(info);

  // ---- condition summary: everything the master and our own readings can tell us
  const epWarnings = eps.reduce((n, e) => n + endpointNotes(e).filter((x) => x.level === 'warn').length, 0);
  const problems = notes.filter((n) => n.level === 'warn').length + (epWarnings > 0 ? 1 : 0) + (device.online === false ? 1 : 0);
  const snrs = eps.map((e) => e.snr).filter((v): v is number => v !== undefined);
  const rates = eps.map((e) => Math.min(e.linkTx ?? 0, e.linkRx ?? 0)).filter((v) => v > 0);
  const poorLinks = eps.filter((e) => e.linkQuality === 'Poor').length;
  const rec = condition?.recorded ?? null;
  // "last 24h", or how long we've actually been recording if that's shorter
  const recWindow = !rec ? '' : rec.windowHours >= 24 ? 'last 24h' : rec.windowHours >= 1 ? `last ${rec.windowHours}h` : `last ${Math.max(1, Math.round(rec.windowHours * 60))} min`;
  const uplink = info?.ethStatus
    ? info.ethStatus === 'On' ? `${info.ethSpeed ?? '?'} Mbps ${(info.ethDuplex ?? '').toLowerCase()} duplex` : info.ethStatus
    : undefined;
  // Prefer what the master's beacon reports; otherwise fall back to this host's
  // own netmask/gateway when the master is on the same subnet.
  const mask = device.netmask ?? network?.netmask;
  const gw = device.gateway ?? network?.gateway;
  const netInferred = (!device.netmask && !!network?.netmask) || (!device.gateway && !!network?.gateway);
  const ipLine = [info?.ipMode ?? device.addressMode, gw && `gw ${gw}`, mask && `mask ${mask}`].filter(Boolean).join(' · ');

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

        {/* ---- condition ---- */}
        <div className="cond">
          <div className={`cond-status ${problems ? 'warn' : 'ok'}`}>
            <span className="cond-icon">{problems ? '⚠' : '✓'}</span>
            <div>
              <div className="cond-title">{!info ? 'Checking…' : problems ? 'Needs attention' : 'Healthy'}</div>
              <div className="muted" style={{ fontSize: 12 }}>
                {!info ? '' : problems
                  ? [notes.some((n) => n.level === 'warn') && 'uplink', epWarnings > 0 && `${epWarnings} endpoint warning${epWarnings === 1 ? '' : 's'}`, device.online === false && 'no discovery beacons'].filter(Boolean).join(' · ')
                  : 'no warnings on the master or its endpoints'}
              </div>
            </div>
          </div>
          <Tile k="Uplink" v={uplink} sub="the master's Ethernet port" bad={notes.some((n) => n.level === 'warn')} />
          <Tile k="Control response" v={condition ? `${condition.responseMs} ms` : undefined} sub="connect, sign-in check and reply" bad={!!condition && condition.responseMs > 2000} />
          <Tile k="Discovery beacon" v={condition?.beaconAgeSeconds == null ? (device.manual ? 'added by IP' : undefined) : `${condition.beaconAgeSeconds}s ago`} sub="expected every few seconds" bad={device.online === false} />
          <Tile k="Powerline network" v={eps.length ? `${eps.length} endpoint${eps.length === 1 ? '' : 's'}` : info ? 'no endpoints' : undefined}
            sub={snrs.length ? `weakest SNR ${Math.min(...snrs)} dB · slowest link ${rates.length ? Math.min(...rates) : 0} Mbps${poorLinks ? ` · ${poorLinks} rated Poor` : ''}` : undefined} bad={poorLinks > 0} />
          <Tile k="Answered checks" v={rec ? (rec.answeredPct === null ? 'collecting…' : `${rec.answeredPct}%`) : undefined}
            sub={rec ? `of once-a-minute checks, ${recWindow}` : 'history recording is off'} bad={!!rec && rec.answeredPct !== null && rec.answeredPct < 99} />
          <Tile k="Reboots / outages" v={rec ? `${rec.reboots} / ${rec.outages}` : undefined}
            sub={rec ? `${recWindow}${rec.endpointDrops ? ` · ${rec.endpointDrops} endpoint drop${rec.endpointDrops === 1 ? '' : 's'}` : ''}` : undefined} bad={!!rec && (rec.reboots > 0 || rec.outages > 0)} />
          <Tile k="Uptime" v={uptime(info?.uptimeSeconds)} sub={info?.uptimeSeconds ? `since ${new Date(Date.now() - info.uptimeSeconds * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : undefined} />
        </div>

        <div className="grid-info" style={{ marginTop: 16 }}>
          <Info k="Model" v={info?.model || device.model} />
          <Info k="Firmware" v={info?.firmware || device.firmware} />
          <Info k="BLE firmware" v={info?.bleFirmware} />
          <Info k="Region" v={info?.region} />
          <Info k="MAC" v={info?.mac || device.wifimac} mono />
          <Info k="Addressing" v={ipLine || undefined} hint={netInferred ? 'gateway and mask from this computer’s network — the master doesn’t report them' : undefined} wide={netInferred} />
          <Info k="Hardware rev" v={info?.hwRev} />
          <Info k="BLE MAC" v={info?.bleMac?.toUpperCase()} mono />
          <Info k="PLC chipset fw" v={info?.plcVersion} mono small />
        </div>

        {notes.map((n) => <div key={n.text} className={`note ${n.level}`}>{n.level === 'warn' ? '⚠ ' : ''}{n.text}</div>)}

        <div className="row" style={{ marginTop: 16, gap: 8 }}>
          <button className="sm" onClick={() => { setNameDraft(info?.name || ''); setEditingName(true); }}>Rename</button>
          <button className="sm" onClick={() => { setPwDraft(''); setSettingPw(true); }}>Shell access (SSH)</button>
          <button className="sm" onClick={() => run(() => api.locate(device.ip), 'Locate blink sent')}>Locate</button>
          <button className="sm" onClick={() => run(() => api.leds(device.ip, true), 'All endpoint LEDs on')}>LEDs on</button>
          <button className="sm" onClick={() => run(() => api.leds(device.ip, false), 'All endpoint LEDs off')}>LEDs off</button>
          <button className="sm" onClick={() => run(() => api.pair(device.ip), 'Pairing window opened')}>Pair</button>
          <button className="sm" onClick={() => askConfirm({ title: 'Reboot master?', body: 'The master and all endpoints will briefly drop offline.', confirmLabel: 'Reboot' }, () => api.reset(device.ip))}>Reboot</button>
          <button className="sm danger" onClick={() => askConfirm({ title: 'Factory reset master?', body: 'Wipes all master configuration and unpairs endpoints.', warn: 'This cannot be undone and will drop the whole PLC network.', confirmWord: 'FACTORY', confirmLabel: 'Factory reset', danger: true }, () => api.factory(device.ip))}>Factory</button>
        </div>

        {settingPw && (() => {
          const sshOn = info?.hasPassword === true;
          const sshOff = info?.hasPassword === false;
          return (
          <div className="card" style={{ margin: '14px 0 0', background: 'var(--panel-2)' }}>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>Shell access (SSH)</div>
            <div className="muted" style={{ fontSize: 12, marginBottom: 10, lineHeight: 1.55 }}>
              The master runs OpenWrt with an SSH server (<code>dropbear</code>) that ships <strong>disabled</strong>.
              Its own firmware enables SSH — and turns telnet off — as soon as a login password is set. That admin
              password <em>is</em> the SSH password, for user <code>ubnt</code> on port&nbsp;22. It's the only
              credential for this master and can't be recovered if lost, so record it somewhere safe. Setting it signs
              you out so you can confirm the new password.
            </div>

            {sshOn && (
              <div className="note ok" style={{ marginBottom: 10 }}>
                A login password is set, so SSH should be reachable. Connect with:
                <div style={{ marginTop: 6 }}><code>ssh ubnt@{device.ip}</code></div>
              </div>
            )}
            {sshOff && (
              <div className="note warn" style={{ marginBottom: 10 }}>
                This master is still on its default password, so SSH isn't enabled yet. Set a password below to turn it on.
              </div>
            )}

            <div className="row" style={{ gap: 8 }}>
              <input
                type="text" value={pwDraft} placeholder={sshOn ? 'New password (rotates SSH login)' : 'New login / SSH password'}
                onChange={(e) => setPwDraft(e.target.value)} style={{ flex: 1 }} autoFocus
                onKeyDown={(e) => { if (e.key === 'Enter' && pwDraft) savePassword(); }}
              />
              <button className="primary" disabled={!pwDraft} onClick={savePassword}>
                {sshOff ? 'Set password & enable SSH' : 'Set password'}
              </button>
              <button className="ghost" onClick={() => setSettingPw(false)}>Cancel</button>
            </div>
          </div>
          );
        })()}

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
          <EndpointCard key={ep.mac} ip={device.ip} ep={ep} latestFw={epFw?.version} onChanged={refresh} askConfirm={askConfirm} tick={tick} tuning={tuning} region={region} regionNote={regionNote}
            label={labels[ep.mac.toUpperCase()]} lanDevices={lan?.devices ?? []} onLabels={setLabels}
            detected={plc?.available ? plc.stations.find((s) => s.mac === ep.mac.toUpperCase() && s.bridged && !s.bridgedIsOwn)?.bridged : undefined} />
        ))}
      </div>

      {/* ---- powerline chips ---- */}
      <PlcCard plc={plc} endpoints={info?.endpoints ?? []} lan={lan?.devices ?? []} />

      {/* ---- history ---- */}
      <HistoryCard ip={device.ip} />
      <EventLog ip={device.ip} />

      {/* ---- firmware / support ---- */}
      <div className="card">
        <h3>Firmware &amp; support <span className="sub">served from the local archive</span></h3>
        <div className="warnbox">
          Images are the original Ubiquiti-signed releases from your archive. The device pulls each image from this dashboard and verifies the vendor signature before flashing. Never interrupt power during an upgrade — a failed flash can brick a unit.
        </div>
        <FwRow
          label="Switch (master) firmware"
          current={info?.firmware}
          status={fwStatus(info?.firmware, switchFw?.version)}
          image={switchFw}
          onUpgrade={() => askConfirm({ title: 'Upgrade switch firmware?', body: `Flashes ${switchFw?.version} to the master.`, warn: 'Do not power off the master during the upgrade.', confirmWord: 'UPGRADE', confirmLabel: 'Flash firmware', danger: true }, () => api.fwUpgrade(device.ip))}
        />
        <FwRow
          label="Switch BLE firmware"
          current={info?.bleFirmware}
          status={fwStatus(info?.bleFirmware, bleFw?.version)}
          image={bleFw}
          onUpgrade={() => askConfirm({ title: 'Upgrade BLE firmware?', body: `Flashes BLE ${bleFw?.version} to the master.`, confirmWord: 'UPGRADE', confirmLabel: 'Flash BLE', danger: true }, () => api.btUpgrade(device.ip))}
        />
        <FwRow
          label={`All endpoints (PLC + ${region.toUpperCase()} PIB)`}
          current={epSummary}
          status={epSummary ? (epBehind === 0 ? 'current' : 'behind') : null}
          image={epFw}
          extra={
            <select value={region} onChange={(e) => setRegionOverride(e.target.value as 'na' | 'eu')} title={regionNote}>
              <option value="na">North America PIB</option>
              <option value="eu">Europe PIB</option>
            </select>
          }
          onUpgrade={() => askConfirm({ title: 'Upgrade all endpoints?', body: `Flashes PLC firmware ${epFw?.version} and the ${region.toUpperCase()} PIB to every paired endpoint.`, warn: `${regionNote} The PIB sets radio-emission parameters — the region must match where these units operate. A failed flash can brick an endpoint.`, confirmWord: 'UPGRADE', confirmLabel: 'Flash all endpoints', danger: true }, () => api.epUpgradeAll(device.ip, region))}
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

function Tile({ k, v, sub, bad }: { k: string; v?: string; sub?: string; bad?: boolean }) {
  return (
    <div className={`tile ${bad ? 'bad' : ''}`}>
      <div className="k">{k}</div>
      <div className="v">{bad && <span className="tile-flag">⚠ </span>}{v || '—'}</div>
      {sub && <div className="s">{sub}</div>}
    </div>
  );
}

function Info({ k, v, mono, small, hint, wide }: { k: string; v?: string; mono?: boolean; small?: boolean; hint?: string; wide?: boolean }) {
  return (
    <div className="kv" style={small || wide ? { gridColumn: 'span 2' } : undefined}>
      <div className="k">{k}</div>
      <div className={`v ${mono ? 'mono' : ''} ${small ? 'small' : ''}`}>{v || '—'}</div>
      {hint && <div className="muted" style={{ fontSize: 11, marginTop: 2 }}>{hint}</div>}
    </div>
  );
}

function FwRow({
  label, current, status, image, onUpgrade, extra,
}: {
  label: string; current?: string; status?: FwStatus | null; image?: FwImage; onUpgrade: () => void; extra?: React.ReactNode;
}) {
  // Say what the button will actually do relative to what is running.
  const verb = status === 'current' ? 'Reflash' : status === 'ahead' ? 'Downgrade to' : 'Flash';
  return (
    <div className="row between" style={{ padding: '10px 0', borderTop: '1px solid var(--border)' }}>
      <div>
        <div style={{ fontWeight: 600 }}>
          {label}
          {status && <span className={`pill ${status === 'current' ? 'on' : 'warn'}`} style={{ marginLeft: 8, fontWeight: 400 }}>{FW_LABEL[status]}</span>}
        </div>
        <div className="muted" style={{ fontSize: 12 }}>
          {current ? `current: ${current} · ` : ''}
          {image ? `archive: ${image.version}` : 'not in archive'}
        </div>
      </div>
      <div className="row" style={{ gap: 8 }}>
        {extra}
        <button className="sm" disabled={!image} onClick={onUpgrade}>{verb} {image?.version ?? ''}</button>
      </div>
    </div>
  );
}
