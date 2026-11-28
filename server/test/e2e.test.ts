/**
 * End-to-end: the real server talking to the bundled simulator over TLS.
 * Runs on free local ports with discovery and beacons off and its own temp
 * session/history files, so it never touches real hardware or a running dashboard.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { sendCommand } from '../src/control.js';

const here = import.meta.dirname;
const tsx = path.resolve(here, '../../node_modules/.bin/tsx');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'em-e2e-'));
const KEY = 'e2e-access-key';
const procs: ChildProcess[] = [];
let base = '';
let simPort = 0;
const IP = '127.0.0.1';

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

async function waitFor(fn: () => Promise<boolean>, ms: number, what: string) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if (await fn()) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(base + url, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    /* non-JSON */
  }
  return { status: res.status, json, headers: res.headers };
};
const info = async () => (await call('GET', `/api/masters/${IP}/info`)).json.info;
const epByName = async (name: string) => (await info()).endpoints.find((e: any) => e.name === name);

before(async () => {
  simPort = await freePort();
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, LOG_LEVEL: 'silent' };
  procs.push(spawn(tsx, [path.join(here, '../src/sim/simulator.ts')], { env: { ...env, SIM_PORT: String(simPort), SIM_BEACONS: '0' }, stdio: 'ignore' }));
  procs.push(
    spawn(tsx, [path.join(here, '../src/index.ts')], {
      env: {
        ...env, PORT: String(port), HOST: '127.0.0.1', CONTROL_PORT: String(simPort), DISCOVERY: '0',
        SESSIONS_FILE: path.join(tmp, 'sessions.json'), HISTORY_DIR: path.join(tmp, 'data'), HISTORY_INTERVAL_S: '15',
        DASHBOARD_TOKEN: KEY, PLC_HELPER: '0',
      },
      stdio: 'ignore',
    }),
  );
  await waitFor(async () => (await fetch(`${base}/api/health`)).ok, 20_000, 'server');
  await waitFor(() => new Promise((r) => { const s = net.connect(simPort, '127.0.0.1', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); }), 20_000, 'simulator');
});

after(() => {
  for (const p of procs) p.kill();
});

test('cross-site and rebinding requests are refused', async () => {
  assert.equal((await call('GET', '/api/devices', undefined, { origin: 'https://evil.example' })).status, 403);
  // fetch() won't let us forge Host, so speak raw HTTP for that one
  const status = await new Promise<number>((resolve) => {
    const s = net.connect(Number(new URL(base).port), '127.0.0.1', () => s.write('GET /api/devices HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n'));
    let buf = '';
    s.on('data', (d) => (buf += d));
    s.on('end', () => resolve(Number(buf.split(' ')[1])));
  });
  assert.equal(status, 403);
});

test('only known device addresses are contacted', async () => {
  assert.equal((await call('POST', '/api/masters/203.0.113.9/auth', { password: 'x' })).status, 404);
  assert.equal((await call('POST', '/api/masters/example.com/auth', { password: 'x' })).status, 400);
  assert.equal((await call('POST', '/api/discover/manual', { ip: 'example.com' })).status, 400);
  assert.equal((await call('POST', '/api/discover/manual', { ip: IP })).status, 200);
});

test('sign-in: wrong password is refused, right password works', async () => {
  const bad = await call('POST', `/api/masters/${IP}/auth`, { password: 'wrong' });
  assert.equal(bad.status, 401);
  assert.equal(bad.json.error, 'wrong password');
  assert.equal((await call('POST', `/api/masters/${IP}/auth`, { password: 'ubnt' })).status, 200);
  const devices = (await call('GET', '/api/devices')).json;
  assert.equal(devices.find((d: any) => d.ip === IP).authed, true);
});

test('info returns the master and its three endpoints', async () => {
  const r = await call('GET', `/api/masters/${IP}/info`);
  assert.equal(r.status, 200);
  assert.equal(r.json.info.name, 'Garage PLC');
  assert.equal(r.json.info.region, 'NA');
  assert.equal(r.json.info.endpoints.length, 3);
  assert.equal(typeof r.json.condition.responseMs, 'number');
  const shed = r.json.info.endpoints.find((e: any) => e.name === 'Shed AP');
  assert.equal(shed.poeVolts, 0);
  assert.equal(shed.firmware, '1.8');
});

test('PoE: bad values are rejected, good ones apply, device errors surface', async () => {
  const shed = await epByName('Shed AP');
  assert.equal((await call('POST', `/api/masters/${IP}/endpoints/${shed.mac}/poe`, { poe: 7 })).status, 400);
  assert.equal((await call('POST', `/api/masters/${IP}/endpoints/${shed.mac}/poe`, {})).status, 400);
  assert.equal((await call('POST', `/api/masters/${IP}/endpoints/${shed.mac}/poe`, { poe: 1 })).status, 200);
  assert.equal((await epByName('Shed AP')).poeVolts, 24);
  const unknown = await call('POST', `/api/masters/${IP}/endpoints/00:00:00:00:00:00/poe`, { poe: 1 });
  assert.equal(unknown.status, 502);
  assert.match(unknown.json.error, /unknown endpoint/);
  assert.equal((await call('POST', `/api/masters/${IP}/endpoints/not-a-mac/locate`)).status, 400);
});

test('LEDs apply to every endpoint; rename and guarded actions behave', async () => {
  const leds = await call('POST', `/api/masters/${IP}/leds`, { on: true });
  assert.equal(leds.status, 200);
  assert.equal(leds.json.endpoints, 3);
  assert.equal((await call('POST', `/api/masters/${IP}/name`, { name: 'Renamed' })).status, 200);
  assert.equal((await info()).name, 'Renamed');
  assert.equal((await call('POST', `/api/masters/${IP}/factory`, {})).status, 400);
  // Bound to localhost: flashing still goes ahead, with images served from the
  // files-only LAN listener (404 only when no firmware archive is present).
  assert.equal((await call('POST', `/api/masters/${IP}/fwupgrade`, {})).status, 400);
  const flash = await call('POST', `/api/masters/${IP}/fwupgrade`, { confirm: 'UPGRADE' });
  assert.ok([200, 404].includes(flash.status), `unexpected status ${flash.status}`);
});

test('dashboard access key login', async () => {
  assert.equal((await call('POST', '/api/login', { key: 'nope' })).status, 401);
  const ok = await call('POST', '/api/login', { key: KEY });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('set-cookie') ?? '', /em_dash=.*HttpOnly/);
});

test('network list and adapter labels', async () => {
  const lan = await call('GET', `/api/masters/${IP}/lan`);
  assert.equal(lan.status, 200);
  assert.ok(Array.isArray(lan.json.devices));
  assert.ok(lan.json.devices.some((d: any) => d.self));
  const shed = await epByName('Shed AP');
  const saved = await call('PUT', `/api/endpoints/${shed.mac}/label`, { note: 'Shed access point', deviceMac: 'aa:bb:cc:dd:ee:ff' });
  assert.equal(saved.status, 200);
  assert.deepEqual((await call('GET', '/api/labels')).json[shed.mac], { note: 'Shed access point', deviceMac: 'AA:BB:CC:DD:EE:FF' });
  assert.equal((await call('PUT', `/api/endpoints/${shed.mac}/label`, { deviceMac: 'bad' })).status, 400);
  assert.equal((await call('PUT', '/api/endpoints/not-a-mac/label', { note: 'x' })).status, 400);
  // the chip helper is switched off for tests, so no real hardware is queried
  assert.deepEqual((await call('GET', `/api/masters/${IP}/plc`)).json, { available: false, reason: 'disabled' });
});

test('history records readings for a signed-in master', { timeout: 40_000 }, async () => {
  await waitFor(async () => {
    const h = (await call('GET', `/api/masters/${IP}/history?hours=1`)).json;
    return h.enabled && h.endpoints.length === 3 && h.endpoints[0].points.length >= 1;
  }, 30_000, 'a history reading');
  const ev = await call('GET', `/api/masters/${IP}/events`);
  assert.equal(ev.status, 200);
  assert.ok(Array.isArray(ev.json.events));
});

test('a session the master no longer accepts drops back to sign-in', async () => {
  // Signing in directly makes the simulator issue a new token, invalidating the server's.
  await sendCommand(IP, 'mstrauth', { password: 'ubnt' }, undefined, { port: simPort, retries: 1 });
  const r = await call('GET', `/api/masters/${IP}/info`);
  assert.equal(r.status, 401);
  assert.match(r.json.error, /not authenticated/);
  const devices = (await call('GET', '/api/devices')).json;
  assert.equal(devices.find((d: any) => d.ip === IP).authed, false);
  // and a control command now fails loudly instead of "succeeding"
  assert.equal((await call('POST', `/api/masters/${IP}/locate`)).status, 401);
});
