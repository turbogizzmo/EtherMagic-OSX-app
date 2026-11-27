/** Unit tests for the protocol, reply classification, security rules and history logic. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'em-unit-'));
process.env.SESSIONS_FILE = path.join(tmp, 'sessions.json');
process.env.DASHBOARD_TOKEN = 'unit-test-key';

const { encodePassword, buildCommand, parseBeacon } = await import('../src/protocol.js');
const { commandFailure, deviceRejected, authenticate } = await import('../src/control.js');
const { evaluate, keyMatches, sessionCookie, hostnameOf } = await import('../src/security.js');
const { normalizeSlaveTable, normalizeInfo } = await import('../src/masters.js');
const { diffEvents, snapshotFrom, HistoryStore } = await import('../src/history.js');
const { parseArp } = await import('../src/network.js');
const { LabelStore } = await import('../src/labels.js');
const { parseTopology, parseLinkStats } = await import('../src/plc.js');

// A reply captured from a real master (fw 1.22), trimmed to one endpoint.
const REAL = {
  medium_time: '0.00', name: 'Switch-A1', fw_version: '1.22', ip_mode: 'dhcp', uptime: 1809,
  ble_mac: '78:8a:20:00:c1:a2', estatus: 'On', defaultpasswd: '0', bomrev: '23', ble_version: '0.7',
  eduplex: 'Full', espeed: '10', ip: '10.0.2.121', mac: '78:8A:20:00:C1:A1', plc_zone: 'NA',
  plc_version: 'MAC-QCA7500-2.2.1.770-00-20160307-CS', status: 'Success',
  slv_table: [{
    txsnr: 5, plc_version: 'MAC-QCA7500-2.2.1.770-00-20160307-CS', attached_device_mac: '', name: 'EndPoint-30',
    estatus: 'Off', hw_ver: 'PLC_POE_SLV: BOM1: 113-00464-07 BOM2: 113-00467-02', fw_upgrading: 0, espeed: '10',
    total_packets: '0', ble_version: '0.0.1', eduplex: 'Half', id: 2, uptime: 0, poe: 48, rxphyrate: 53,
    mac: '78:8A:20:00:86:30', rxsnr: 4, sw_ver: '1.10', txphyrate: 57,
  }],
};

test('password obfuscation matches the legacy app', () => {
  assert.equal(encodePassword('ubnt'), '1803091d');
});

test('commands carry the fields the master expects', () => {
  assert.deepEqual(JSON.parse(buildCommand('slvallledon', { slvmac: 'AA' }, 't')), { cmd: 'slvallledon', authToken: 't', slvmac: 'AA' });
  assert.deepEqual(JSON.parse(buildCommand('slvsetpoe', { slvmac: 'AA', poe: 2 }, 't')), { cmd: 'slvsetpoe', authToken: 't', slvmac: 'AA', poe: 2 });
  assert.equal('authToken' in JSON.parse(buildCommand('plclinkquality')), false);
  assert.equal(JSON.parse(buildCommand('mstrauth', { password: 'ubnt' })).password, '1803091d');
});

test('malformed beacons never throw', () => {
  for (const bytes of [[1, 0, 0, 1, 10], [1, 0, 0, 3, 10, 0, 0], [1, 0, 0, 4, 11, 0, 9, 65], [1, 0, 0, 3, 48, 0, 0], [9, 9], []]) {
    assert.doesNotThrow(() => parseBeacon(Buffer.from(bytes), '1.2.3.4'));
  }
});

test('a valid beacon parses and identifies a master', () => {
  const v = Buffer.from('ETHERMAGIC-SWITCH');
  const body = Buffer.concat([Buffer.from([1, 0, 6, 1, 2, 3, 4, 5, 6]), Buffer.from([10, 0, 4, 0, 0, 4, 248]), Buffer.from([12, 0, v.length]), v]);
  const hdr = Buffer.alloc(4);
  hdr[0] = 1;
  hdr.writeUInt16BE(body.length, 2);
  const d = parseBeacon(Buffer.concat([hdr, body]), '1.2.3.4')!;
  assert.equal(d.isMaster, true);
  assert.equal(d.wifimac, '01:02:03:04:05:06');
  assert.equal(d.uptimeSeconds, 1272);
});

test('device replies are only a success when the master says so', () => {
  const r = (json: any, raw = JSON.stringify(json)) => ({ ok: true, raw, json });
  assert.equal(commandFailure(r({ status: 'Success' })), null);
  assert.equal(commandFailure(r({ status: 'ok' })), null);
  assert.match(commandFailure(r({ status: 'Error', error: 'unauthorized' }))!, /unauthorized/);
  assert.match(commandFailure(r({ foo: 1 }))!, /no status/);
  assert.match(commandFailure({ ok: true, raw: 'garbage', json: undefined })!, /unexpected response/);
  assert.equal(commandFailure({ ok: false, raw: '', error: 'timeout' }), 'timeout');
  assert.equal(deviceRejected(r({ status: 'Error' })), true);
  assert.equal(deviceRejected({ ok: false, raw: '', error: 'timeout' }), false);
});

test('an unreachable master is not reported as a wrong password', async () => {
  const res = await authenticate('127.0.0.1', 'x', { port: 1, retries: 1, timeoutMs: 1500 });
  assert.equal(res.token, null);
  assert.ok(res.unreachable);
});

test('real master replies normalize into the dashboard shape', () => {
  const info = normalizeInfo(REAL);
  assert.equal(info.firmware, '1.22');
  assert.equal(info.region, 'NA');
  assert.equal(info.hwRev, '23');
  assert.equal(info.hasPassword, true);
  const [ep] = normalizeSlaveTable(REAL);
  assert.equal(ep.mac, '78:8A:20:00:86:30');
  assert.equal(ep.poeVolts, 48);
  assert.equal(ep.poe, 2);
  assert.equal(ep.snr, 4);
  assert.equal(ep.linkQuality, 'Poor');
  assert.equal(ep.online, true);
  assert.equal(ep.attachedMac, undefined);
  assert.equal(normalizeSlaveTable({ slv_table: [{ mac: 'x', txphyrate: 0, rxphyrate: 0 }] })[0].online, false);
});

test('security: host, origin and access-key rules', () => {
  const L = '127.0.0.1', R = '10.9.9.9';
  const lan = Object.values(os.networkInterfaces()).flat().find((n) => n && n.family === 'IPv4' && !n.internal)?.address ?? '127.0.0.1';
  const status = (req: any) => evaluate(req)?.status ?? null;
  assert.equal(status({ url: '/api/devices', headers: { host: 'localhost:4000' }, remoteAddress: L }), null);
  assert.equal(status({ url: '/api/devices', headers: { host: 'evil.example' }, remoteAddress: L }), 403);
  assert.equal(status({ url: '/api/devices', headers: {}, remoteAddress: L }), 403);
  assert.equal(status({ url: '/api/x', headers: { host: 'localhost:4000', origin: 'https://evil.example' }, remoteAddress: L }), 403);
  assert.equal(status({ url: '/api/x', headers: { host: 'localhost:4000', origin: 'null' }, remoteAddress: L }), 403);
  assert.equal(status({ url: '/api/x', headers: { host: 'localhost:4000', origin: 'http://localhost:5173' }, remoteAddress: L }), null);
  assert.equal(status({ url: '/ws', headers: { host: '127.0.0.1:4000', origin: 'https://evil.example' }, remoteAddress: L }), 403);
  assert.equal(status({ url: '/fw/a/b.bin', headers: {}, remoteAddress: R }), null);
  assert.equal(status({ url: '/', headers: { host: `${lan}:4000` }, remoteAddress: R }), null);
  assert.equal(status({ url: '/api/login', headers: { host: `${lan}:4000` }, remoteAddress: R }), null);
  assert.equal(status({ url: '/api/devices', headers: { host: `${lan}:4000` }, remoteAddress: R }), 401);
  assert.equal(status({ url: '/ws', headers: { host: `${lan}:4000` }, remoteAddress: R }), 401);
  assert.equal(status({ url: '/api/devices', headers: { host: `${lan}:4000`, cookie: 'em_dash=forged' }, remoteAddress: R }), 401);
  const cookie = sessionCookie().split(';')[0];
  assert.equal(status({ url: '/api/devices', headers: { host: `${lan}:4000`, cookie: `a=b; ${cookie}` }, remoteAddress: R }), null);
  assert.equal(keyMatches('unit-test-key'), true);
  assert.equal(keyMatches('nope'), false);
  assert.equal(keyMatches(''), false);
  assert.equal(hostnameOf('[::1]:4000'), '::1');
});

test('history: changes between readings become events', () => {
  const t0 = 1_800_000_000_000;
  const ep = (mac: string, o: any = {}) => ({ ...REAL.slv_table[0], mac, name: 'EP-' + mac.slice(-2), estatus: 'On', ...o });
  const A = 'AA:00:00:00:00:01', B = 'AA:00:00:00:00:02';
  const base = snapshotFrom({ ...REAL, uptime: 1000, slv_table: [ep(A), ep(B)] }, t0)!;
  const texts = (over: any, eps: any[]) => diffEvents(base, snapshotFrom({ ...REAL, uptime: 1060, ...over, slv_table: eps }, t0 + 60_000)!).map((e) => e.text);
  assert.deepEqual(diffEvents(null, base), []);
  assert.deepEqual(texts({}, [ep(A), ep(B)]), []);
  assert.match(texts({ uptime: 20 }, [ep(A), ep(B)])[0], /rebooted/);
  assert.deepEqual(texts({}, [ep(A)]), ['EP-02 dropped off the powerline network']);
  assert.deepEqual(texts({}, [ep(A), ep(B), ep('AA:00:00:00:00:03')]), ['EP-03 joined the powerline network']);
  assert.deepEqual(texts({}, [ep(A, { poe: 0 }), ep(B)]), ['EP-01 PoE changed 48V → Off']);
  assert.deepEqual(texts({}, [ep(A, { estatus: 'Off', txphyrate: 0, rxphyrate: 0 }), ep(B)]), ['EP-01 lost its powerline link', 'EP-01 Ethernet link down']);
  assert.deepEqual(texts({ fw_version: '1.23', espeed: '1000' }, [ep(A), ep(B)]), ['Master firmware changed 1.22 → 1.23', 'Master uplink changed 10M Full → 1000M Full']);
});

test('history: readings are stored, bucketed, summarized and pruned', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'hist-'));
  const store = new HistoryStore(dir, 30);
  const now = Date.now();
  for (let i = 120; i >= 0; i--) store.record('10.0.0.9', snapshotFrom({ ...REAL, uptime: 9000 - i * 60 }, now - i * 60_000)!);
  const q = store.query(REAL.mac, now - 3_600_000, now, 240, 60_000);
  assert.equal(q.bucketMs, 60_000);
  assert.equal(q.endpoints.length, 1);
  assert.ok(q.endpoints[0].points.length >= 60);
  assert.deepEqual(q.endpoints[0].points.at(-1)!.slice(1), [57, 53, 5, 4]);
  assert.equal(store.query(REAL.mac, now - 86_400_000, now, 240, 60_000).bucketMs, 360_000);
  const c = store.condition(REAL.mac, 60_000, now);
  assert.equal(c.reboots, 0);
  assert.ok(c.answeredPct !== null && c.answeredPct >= 99);
  const again = new HistoryStore(dir, 30);
  assert.equal(again.macFor('10.0.0.9'), REAL.mac);
  fs.writeFileSync(path.join(dir, 'links-2020-01-01.jsonl'), '{}\n');
  again.prune();
  assert.equal(fs.existsSync(path.join(dir, 'links-2020-01-01.jsonl')), false);
});

test('ARP tables from macOS and Linux parse into ip/mac pairs', () => {
  const mac = [
    '? (10.0.2.1) at 0:1c:42:a:b:c on en0 ifscope [ethernet]',
    '? (10.0.2.77) at (incomplete) on en0 ifscope [ethernet]',
    '? (10.0.2.255) at ff:ff:ff:ff:ff:ff on en0 ifscope [ethernet]',
    '? (224.0.0.251) at 1:0:5e:0:0:fb on en0 ifscope permanent [ethernet]',
    'cam.lan (10.0.2.57) at 78:8a:20:11:22:33 on en0 ifscope [ethernet]',
  ].join('\n');
  assert.deepEqual(parseArp(mac), [
    { ip: '10.0.2.1', mac: '00:1C:42:0A:0B:0C' },
    { ip: '10.0.2.57', mac: '78:8A:20:11:22:33' },
  ]);
  const linux = '10.0.2.1 dev eth0 lladdr aa:bb:cc:dd:ee:ff REACHABLE\n10.0.2.9 dev eth0  FAILED';
  assert.deepEqual(parseArp(linux), [{ ip: '10.0.2.1', mac: 'AA:BB:CC:DD:EE:FF' }]);
});

test('adapter labels are saved, validated, reloaded and cleared', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'labels-'));
  const store = new LabelStore(dir);
  assert.equal(store.set('aa:00:00:00:00:01', { note: '  Driveway camera ', deviceMac: '78:8a:20:11:22:33' }), null);
  assert.deepEqual(store.all(), { 'AA:00:00:00:00:01': { note: 'Driveway camera', deviceMac: '78:8A:20:11:22:33' } });
  assert.equal(store.set('AA:00:00:00:00:01', { deviceMac: 'nonsense' }), 'invalid device MAC');
  assert.deepEqual(new LabelStore(dir).all(), store.all());
  store.set('AA:00:00:00:00:01', { note: '', deviceMac: '' });
  assert.deepEqual(store.all(), {});
});

test('powerline chip topology and link counters parse (output captured from real QCA7500s)', () => {
  const topo = [
    ' P/L NET TEI ------ MAC ------ ------ BDA ------  TX  RX CHIPSET FIRMWARE',
    ' LOC CCO 001 78:8A:20:00:C1:A3 02:00:00:A1:59:66 n/a n/a QCA7500 MAC-QCA7500-2.2.1.770-00-20160307-CS',
    ' REM STA 002 78:8A:20:00:82:E2 02:00:00:C2:0D:DA 083 061 QCA7500 MAC-QCA7500-2.2.1.770-00-20160307-CS',
    ' REM STA 003 78:8A:20:00:86:30 78:8A:20:00:86:31 124 201 QCA7500 MAC-QCA7500-2.2.1.770-00-20160307-CS',
  ].join('\n');
  const s = parseTopology(topo);
  assert.equal(s.length, 3);
  assert.deepEqual([s[0].local, s[0].role, s[0].txMbps], [true, 'CCO', undefined]);
  assert.deepEqual([s[1].mac, s[1].bridged, s[1].bridgedIsOwn, s[1].txMbps, s[1].rxMbps], ['78:8A:20:00:82:E2', '02:00:00:C2:0D:DA', false, 83, 61]);
  assert.equal(s[2].bridgedIsOwn, true);
  assert.deepEqual(parseTopology('plcstat: Could not open bpf device'), []);
  // replies heard twice (two queries overlapping) must not double the list
  assert.equal(parseTopology(topo + '\n' + topo).length, 3);

  const stats = [
    '   DIR ----------- PBs PASS ----------- PBs FAIL PBs ERR ---------- MPDU ACKD ---------- MPDU FAIL',
    '    TX                56111                17244  23.51%                 6555                    0                   28   0.00%',
    '    RX                 6741                 2349  25.84%                 3036                    0   0.00%',
    '',
    '   PHY ----------- PBs PASS ----------- PBs FAIL PBs ERR ----------- BER PASS ----------- BER FAIL BER ERR',
    ' 0  57                 1249                  233  15.72%               127597                51779  28.87%',
  ].join('\n');
  assert.deepEqual(parseLinkStats(stats), { tx: { pass: 56111, fail: 17244, errPct: 23.5 }, rx: { pass: 6741, fail: 2349, errPct: 25.8 } });
  assert.deepEqual(parseLinkStats(''), {});
});
