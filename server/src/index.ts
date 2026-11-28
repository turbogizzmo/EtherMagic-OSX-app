/**
 * EtherMagic Dashboard server: discovery + control API + firmware host + WS.
 */
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { WebSocketServer } from 'ws';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { DiscoveryService } from './discovery.js';
import { sendCommand, authenticate, commandFailure, deviceRejected, forgetCertificate, type SendOptions } from './control.js';
import { loadCatalog, lanAddress, lanAddressFor } from './firmware.js';
import { FirmwareHost } from './fwhost.js';
import {
  setToken,
  getToken,
  clearToken,
  isAuthed,
  normalizeInfo,
  normalizeSlaveTable,
} from './masters.js';
import { Poe, type Cmd, type CmdParams } from './protocol.js';
import { evaluate, keyMatches, sessionCookie, accessKey } from './security.js';
import { HistoryStore, startSampler } from './history.js';
import { inferNetwork, lanDevices, ifaceNameFor } from './network.js';
import { readPlc } from './plc.js';
import { LabelStore } from './labels.js';

const PORT = Number(process.env.PORT ?? 4000);
// Bind to localhost by default so the dashboard isn't exposed on the LAN.
// Set HOST=0.0.0.0 to reach it from other devices. Flashing firmware works
// either way: when bound to localhost, a files-only listener is opened on the
// LAN for the masters to pull images from (see fwhost.ts).
const HOST = process.env.HOST ?? '127.0.0.1';
const boundToLocalhost = HOST === '127.0.0.1' || HOST === 'localhost' || HOST === '::1';

/** Control-channel options from env (so a local simulator can be targeted). */
function controlOpts(): SendOptions {
  const opts: SendOptions = {};
  if (process.env.CONTROL_PORT) opts.port = Number(process.env.CONTROL_PORT);
  if (process.env.CONTROL_TLS === '0' || process.env.CONTROL_TLS === 'false') opts.tls = false;
  return opts;
}

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });
const discovery = new DiscoveryService();
let catalog = loadCatalog();

// Link history + event log (set HISTORY=0 to turn the background sampler off).
const historyEnabled = process.env.HISTORY !== '0' && process.env.HISTORY !== 'false';
const HISTORY_INTERVAL_MS = Math.max(15, Number(process.env.HISTORY_INTERVAL_S ?? 60) || 60) * 1000;
const history = new HistoryStore(
  process.env.HISTORY_DIR ?? path.resolve(import.meta.dirname, '../data'),
  Math.max(1, Number(process.env.HISTORY_DAYS ?? 30) || 30),
);

// --- access control for the dashboard itself (see security.ts) --------------
app.addHook('onRequest', async (req, reply) => {
  const denied = evaluate({ url: req.url, headers: req.headers, remoteAddress: req.socket.remoteAddress });
  if (denied) return reply.code(denied.status).send(denied.body);
});

// Only talk to devices we actually know about: the :ip in a route decides where
// the server opens a control connection (and sends the password), so it must be
// an IP literal that discovery heard, the user added, or we hold a session for.
const MAC_RE = /^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/;
app.addHook('preHandler', async (req, reply) => {
  const { ip, mac } = (req.params ?? {}) as { ip?: string; mac?: string };
  if (ip !== undefined) {
    if (!net.isIPv4(ip)) return reply.code(400).send({ error: 'invalid device address' });
    if (!discovery.knows(ip) && !isAuthed(ip)) return reply.code(404).send({ error: 'unknown device — discover it or add it by IP first' });
  }
  if (mac !== undefined && !MAC_RE.test(mac)) return reply.code(400).send({ error: 'invalid endpoint MAC' });
});

app.post<{ Body: { key?: string } }>('/api/login', async (req, reply) => {
  if (!keyMatches(req.body?.key)) {
    await new Promise((r) => setTimeout(r, 400));
    return reply.code(401).send({ ok: false, error: 'wrong access key' });
  }
  reply.header('set-cookie', sessionCookie());
  return { ok: true };
});

// --- firmware file host: masters pull images from here ---------------------
if (fs.existsSync(catalog.dir)) {
  app.register(fastifyStatic, { root: catalog.dir, prefix: '/fw/', decorateReply: false });
}

// --- serve the built web app in production ---------------------------------
// WEB_DIST lets a packaged build (e.g. the Mac app) point at its bundled copy.
const webDist = process.env.WEB_DIST ?? path.resolve(import.meta.dirname, '../../web/dist');
if (fs.existsSync(webDist)) {
  app.register(fastifyStatic, { root: webDist, prefix: '/', decorateReply: true });
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api') || req.url.startsWith('/fw')) {
      reply.code(404).send({ error: 'not found' });
    } else {
      reply.sendFile('index.html');
    }
  });
}

// --- helpers ---------------------------------------------------------------
const deviceList = () => discovery.list().map((d) => ({ ...d, authed: isAuthed(d.ip) }));
/** Push the device list to every open dashboard (assigned once the WebSocket server is up). */
let broadcastDevices: () => void = () => {};

async function cmd(ip: string, c: Cmd, params: CmdParams = {}) {
  return sendCommand(ip, c, params, getToken(ip), controlOpts());
}

/**
 * Run a control command and only report success when the device confirmed it.
 * An unreachable master or a non-success status becomes a 502 with the reason,
 * so the UI never shows "done" for a command that did not apply.
 */
async function exec(reply: any, ip: string, c: Cmd, params: CmdParams = {}) {
  const res = await cmd(ip, c, params);
  const failure = commandFailure(res);
  if (failure) return reply.code(502).send({ ok: false, error: failure, raw: res.raw });
  return res;
}

// --- discovery -------------------------------------------------------------
app.get('/api/health', async () => ({ ok: true, firmwareDir: catalog.dir, lan: lanAddress() }));

app.get('/api/devices', async () => {
  return deviceList();
});

app.post('/api/discover/probe', async () => {
  discovery.probe(true);
  return { ok: true };
});

app.post<{ Body: { ip: string } }>('/api/discover/manual', async (req, reply) => {
  const ip = typeof req.body?.ip === 'string' ? req.body.ip.trim() : '';
  if (!net.isIPv4(ip)) return reply.code(400).send({ error: 'enter an IPv4 address, e.g. 192.168.1.20' });
  discovery.addManual(ip);
  return { ok: true };
});

// --- auth ------------------------------------------------------------------
const CERT_CHANGED =
  "This master's TLS certificate is different from the one seen before. That is expected if the unit was replaced " +
  'or re-flashed; otherwise something else may be answering at its address. Your password was not sent.';

app.post<{ Params: { ip: string }; Body: { password: string; trustNewCertificate?: boolean } }>(
  '/api/masters/:ip/auth',
  async (req, reply) => {
    const { ip } = req.params;
    if (typeof req.body?.password !== 'string') return reply.code(400).send({ ok: false, error: 'password required' });
    // The user explicitly accepted a changed certificate: pin whatever is presented now.
    if (req.body.trustNewCertificate === true) forgetCertificate(ip, controlOpts());
    const { token, unreachable, certChanged } = await authenticate(ip, req.body.password, controlOpts());
    if (certChanged) return reply.code(409).send({ ok: false, code: 'cert-changed', error: CERT_CHANGED });
    if (unreachable) return reply.code(502).send({ ok: false, error: `could not reach the master: ${unreachable}` });
    if (!token) return reply.code(401).send({ ok: false, error: 'wrong password' });
    setToken(ip, token);
    broadcastDevices();
    return { ok: true };
  },
);

app.post<{ Params: { ip: string } }>('/api/masters/:ip/logout', async (req) => {
  clearToken(req.params.ip);
  broadcastDevices();
  return { ok: true };
});

// First-time setup for a factory-default master: it has no password yet, so we
// set one (mstrsetpwd, no prior token) then authenticate with it.
app.post<{ Params: { ip: string }; Body: { password: string } }>(
  '/api/masters/:ip/setup',
  async (req, reply) => {
    const { ip } = req.params;
    const password = req.body?.password;
    if (!password || typeof password !== 'string') return reply.code(400).send({ ok: false, error: 'password required' });
    const set = await sendCommand<Record<string, any>>(ip, 'mstrsetpwd', { password }, '', controlOpts());
    if (process.env.DEBUG_AUTH) app.log.info(`[setup] ${ip} mstrsetpwd raw=${JSON.stringify(set.raw)} err=${set.error ?? ''}`);
    const status = String(set.json?.status ?? '').toLowerCase();
    if (!set.ok || (status && status !== 'success' && status !== 'ok')) {
      return reply.code(502).send({ ok: false, error: set.error || `device returned: ${set.raw || 'no response'}` });
    }
    const { token, unreachable } = await authenticate(ip, password, controlOpts());
    if (!token) {
      return reply.code(502).send({
        ok: false,
        error: unreachable ? `password set, but the master then became unreachable: ${unreachable}` : 'password set, but signing in with it afterward failed',
      });
    }
    setToken(ip, token);
    broadcastDevices();
    return { ok: true };
  },
);

// --- monitor ---------------------------------------------------------------
app.get<{ Params: { ip: string } }>('/api/masters/:ip/info', async (req, reply) => {
  const { ip } = req.params;
  if (!isAuthed(ip)) return reply.code(401).send({ error: 'not authenticated' });
  const started = performance.now();
  const res = await cmd(ip, 'mstrinfo');
  const responseMs = Math.round(performance.now() - started);
  if (deviceRejected(res)) {
    // The master answered but refused mstrinfo: the saved session token is no
    // longer valid (e.g. after a reboot or password change). Drop it so the UI
    // asks for the password instead of rendering an empty master.
    clearToken(ip);
    broadcastDevices();
    return reply.code(401).send({ error: `not authenticated — the master rejected the saved session (${commandFailure(res)})` });
  }
  const failure = commandFailure(res);
  if (failure) return reply.code(502).send({ error: failure });
  const info = normalizeInfo(res.json);
  // Endpoints live in plclinkquality's slv_table, not mstrinfo.
  const lq = await cmd(ip, 'plclinkquality');
  if (lq.ok && lq.json) info.endpoints = normalizeSlaveTable(lq.json);
  const mac = history.macFor(ip);
  const beacon = discovery.list().find((d) => d.ip === ip && !d.manual);
  return {
    info,
    raw: res.json ?? res.raw,
    linkRaw: lq.json,
    network: await inferNetwork(ip),
    condition: {
      // connect + TLS handshake + command + reply, as measured from this host
      responseMs,
      beaconAgeSeconds: beacon ? Math.round((Date.now() - beacon.lastSeen) / 1000) : null,
      recorded: historyEnabled && mac ? history.condition(mac, HISTORY_INTERVAL_MS) : null,
    },
  };
});

app.get<{ Params: { ip: string } }>('/api/masters/:ip/linkquality', async (req, reply) => {
  const { ip } = req.params;
  if (!isAuthed(ip)) return reply.code(401).send({ error: 'not authenticated' });
  const res = await cmd(ip, 'plclinkquality');
  if (!res.ok) return reply.code(502).send({ error: res.error });
  return { raw: res.json ?? res.raw };
});

app.post<{ Params: { ip: string; mac: string } }>(
  '/api/masters/:ip/endpoints/:mac/pairstatus',
  async (req, reply) => {
    const { ip, mac } = req.params;
    if (!isAuthed(ip)) return reply.code(401).send({ error: 'not authenticated' });
    const res = await cmd(ip, 'slvgetpairstatus', { slvmac: mac });
    if (!res.ok) return reply.code(502).send({ error: res.error });
    return { raw: res.json ?? res.raw };
  },
);

// --- address lookup + "what's plugged in" labels ----------------------------
// /lan is only this computer's existing ARP table (no scanning): it lets the UI
// show an IP and name beside a MAC, and offers devices to link to an adapter.
const labels = new LabelStore(history.dir);

app.get<{ Params: { ip: string } }>('/api/masters/:ip/lan', async (req, reply) => {
  if (!guard(req, reply)) return;
  return lanDevices(req.params.ip);
});

// Direct readings from the powerline chips, when the read-only helper is installed.
app.get<{ Params: { ip: string } }>('/api/masters/:ip/plc', async (req, reply) => {
  if (!guard(req, reply)) return;
  return readPlc(ifaceNameFor(req.params.ip));
});

app.get('/api/labels', async () => labels.all());

app.put<{ Params: { mac: string }; Body: { note?: string; deviceMac?: string } }>('/api/endpoints/:mac/label', async (req, reply) => {
  const error = labels.set(req.params.mac, req.body ?? {});
  if (error) return reply.code(400).send({ error });
  return { ok: true, labels: labels.all() };
});

// --- history ---------------------------------------------------------------
const RANGE_HOURS = [1, 6, 24, 168, 720];

app.get<{ Params: { ip: string }; Querystring: { hours?: string } }>('/api/masters/:ip/history', async (req, reply) => {
  const { ip } = req.params;
  if (!isAuthed(ip)) return reply.code(401).send({ error: 'not authenticated' });
  const asked = Number(req.query.hours ?? 24);
  const hours = RANGE_HOURS.includes(asked) ? asked : 24;
  const to = Date.now();
  const from = to - hours * 3_600_000;
  const mac = history.macFor(ip);
  const base = { enabled: historyEnabled, intervalSeconds: HISTORY_INTERVAL_MS / 1000, retentionDays: history.retentionDays, hours };
  if (!mac) return { ...base, from, to, bucketMs: HISTORY_INTERVAL_MS, endpoints: [] };
  return { ...base, ...history.query(mac, from, to, 240, HISTORY_INTERVAL_MS) };
});

app.get<{ Params: { ip: string }; Querystring: { limit?: string } }>('/api/masters/:ip/events', async (req, reply) => {
  const { ip } = req.params;
  if (!isAuthed(ip)) return reply.code(401).send({ error: 'not authenticated' });
  const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 100) || 100));
  const mac = history.macFor(ip);
  return { enabled: historyEnabled, events: mac ? history.events(mac, limit) : [] };
});

// --- control: master -------------------------------------------------------
function guard(req: any, reply: any): boolean {
  if (!isAuthed(req.params.ip)) {
    reply.code(401).send({ error: 'not authenticated' });
    return false;
  }
  return true;
}

app.post<{ Params: { ip: string }; Body: { name: string } }>(
  '/api/masters/:ip/name',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    if (typeof req.body?.name !== 'string') return reply.code(400).send({ error: 'name required' });
    return exec(reply, req.params.ip, 'mstrsetname', { name: req.body.name });
  },
);

app.post<{ Params: { ip: string } }>('/api/masters/:ip/locate', async (req, reply) => {
  if (!guard(req, reply)) return;
  return exec(reply, req.params.ip, 'mstrlocate');
});

app.post<{ Params: { ip: string } }>('/api/masters/:ip/reset', async (req, reply) => {
  if (!guard(req, reply)) return;
  return exec(reply, req.params.ip, 'mstrreset');
});

app.post<{ Params: { ip: string }; Body: { confirm?: string } }>(
  '/api/masters/:ip/factory',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    if (req.body?.confirm !== 'FACTORY') return reply.code(400).send({ error: 'confirmation required' });
    return exec(reply, req.params.ip, 'mstrfactory');
  },
);

app.post<{ Params: { ip: string } }>('/api/masters/:ip/pair', async (req, reply) => {
  if (!guard(req, reply)) return;
  return exec(reply, req.params.ip, 'mstrpair');
});

app.post<{ Params: { ip: string }; Body: { password: string } }>(
  '/api/masters/:ip/password',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    if (!req.body?.password || typeof req.body.password !== 'string') return reply.code(400).send({ error: 'password required' });
    return exec(reply, req.params.ip, 'mstrsetpwd', { password: req.body.password });
  },
);

app.post<{ Params: { ip: string }; Body: { on: boolean } }>(
  '/api/masters/:ip/leds',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    // "All LEDs" means all LEDs of ONE endpoint: the legacy app sends the command
    // once per endpoint with its slvmac. Apply it across the master's endpoints.
    const ip = req.params.ip;
    const lq = await cmd(ip, 'plclinkquality');
    const lqFailure = commandFailure(lq);
    if (lqFailure) return reply.code(502).send({ ok: false, error: lqFailure });
    const endpoints = normalizeSlaveTable(lq.json).filter((e) => e.mac);
    if (endpoints.length === 0) return reply.code(409).send({ ok: false, error: 'this master has no endpoints' });
    const c: Cmd = req.body?.on ? 'slvallledon' : 'slvallledoff';
    const failed: string[] = [];
    for (const e of endpoints) {
      const failure = commandFailure(await cmd(ip, c, { slvmac: e.mac }));
      if (failure) failed.push(`${e.name || e.mac}: ${failure}`);
    }
    if (failed.length) return reply.code(502).send({ ok: false, error: `LED command failed for ${failed.join('; ')}` });
    return { ok: true, endpoints: endpoints.length };
  },
);

// --- control: endpoints ----------------------------------------------------
app.post<{ Params: { ip: string; mac: string }; Body: { name: string } }>(
  '/api/masters/:ip/endpoints/:mac/name',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    if (typeof req.body?.name !== 'string') return reply.code(400).send({ error: 'name required' });
    return exec(reply, req.params.ip, 'slvsetname', { slvmac: req.params.mac, name: req.body.name });
  },
);

app.post<{ Params: { ip: string; mac: string }; Body: { poe: number } }>(
  '/api/masters/:ip/endpoints/:mac/poe',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    const poe = req.body?.poe as any;
    // Never guess a PoE setting: an unknown value must not silently cut power.
    if (![Poe.OFF, Poe.V24, Poe.V48].includes(poe)) {
      return reply.code(400).send({ error: 'poe must be 0 (off), 1 (24V) or 2 (48V)' });
    }
    return exec(reply, req.params.ip, 'slvsetpoe', { slvmac: req.params.mac, poe });
  },
);

app.post<{ Params: { ip: string; mac: string } }>(
  '/api/masters/:ip/endpoints/:mac/locate',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    return exec(reply, req.params.ip, 'slvlocate', { slvmac: req.params.mac });
  },
);

app.post<{ Params: { ip: string; mac: string } }>(
  '/api/masters/:ip/endpoints/:mac/reset',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    return exec(reply, req.params.ip, 'slvreset', { slvmac: req.params.mac });
  },
);

app.post<{ Params: { ip: string; mac: string }; Body: { confirm?: string } }>(
  '/api/masters/:ip/endpoints/:mac/factory',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    if (req.body?.confirm !== 'FACTORY') return reply.code(400).send({ error: 'confirmation required' });
    return exec(reply, req.params.ip, 'slvfactory', { slvmac: req.params.mac });
  },
);

// --- firmware --------------------------------------------------------------
app.get('/api/firmware', async () => {
  catalog = loadCatalog();
  const lan = lanAddress();
  const base = `http://${lan}:${PORT}`;
  return {
    dir: catalog.dir,
    lan,
    base,
    images: catalog.images.map((i) => ({ ...i, url: base + i.urlPath })),
    latest: catalog.latest,
  };
});

// When the dashboard is bound to localhost the masters cannot reach its /fw/
// route, so images are served from a files-only LAN listener instead, started
// on the first upgrade request.
const fwHost = new FirmwareHost(() => new Map(catalog.images.filter((i) => i.exists).map((i) => [i.urlPath, i.localPath])));

/** URL a given master can pull the latest image of a product from. */
async function imageUrl(product: string, masterIp: string): Promise<{ url: string; md5: string } | null> {
  const img = catalog.latest[product];
  if (!img || !img.exists) return null;
  const port = boundToLocalhost ? await fwHost.ensure() : PORT;
  return { url: `http://${lanAddressFor(masterIp)}:${port}${img.urlPath}`, md5: img.md5 };
}

app.post<{ Params: { ip: string }; Body: { confirm?: string } }>(
  '/api/masters/:ip/fwupgrade',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    if (req.body?.confirm !== 'UPGRADE') return reply.code(400).send({ error: 'confirmation required' });
    const img = await imageUrl('ethermagic-switch-kernel', req.params.ip);
    if (!img) return reply.code(404).send({ error: 'switch firmware image not available in archive' });
    return exec(reply, req.params.ip, 'mstrfwupgrade', { imgLink: img.url, md5sum: img.md5 });
  },
);

app.post<{ Params: { ip: string }; Body: { confirm?: string } }>(
  '/api/masters/:ip/btupgrade',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    if (req.body?.confirm !== 'UPGRADE') return reply.code(400).send({ error: 'confirmation required' });
    const img = await imageUrl('ethermagic-switch-ble', req.params.ip);
    if (!img) return reply.code(404).send({ error: 'switch BLE firmware not available in archive' });
    return exec(reply, req.params.ip, 'mstrbtupgrade', { imgLink: img.url, md5sum: img.md5 });
  },
);

app.post<{ Params: { ip: string }; Body: { region: 'na' | 'eu'; confirm?: string } }>(
  '/api/masters/:ip/endpoints/upgradeall',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    if (req.body?.confirm !== 'UPGRADE') return reply.code(400).send({ error: 'confirmation required' });
    const nvm = await imageUrl('ethermagic-endpoint-plc-fw', req.params.ip);
    const pib = await imageUrl(req.body.region === 'eu' ? 'ethermagic-endpoint-plc-eu-pib' : 'ethermagic-endpoint-plc-na-pib', req.params.ip);
    if (!nvm || !pib) return reply.code(404).send({ error: 'endpoint firmware/PIB not available in archive' });
    const ver = catalog.latest['ethermagic-endpoint-plc-fw']?.version;
    return exec(reply, req.params.ip, 'slvfwupgradeall', { plcVersion: ver, plcLink: nvm.url, pibLink: pib.url });
  },
);

app.post<{ Params: { ip: string; mac: string }; Body: { region: 'na' | 'eu'; confirm?: string } }>(
  '/api/masters/:ip/endpoints/:mac/fwupgrade',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    if (req.body?.confirm !== 'UPGRADE') return reply.code(400).send({ error: 'confirmation required' });
    const nvm = await imageUrl('ethermagic-endpoint-plc-fw', req.params.ip);
    const pib = await imageUrl(req.body.region === 'eu' ? 'ethermagic-endpoint-plc-eu-pib' : 'ethermagic-endpoint-plc-na-pib', req.params.ip);
    if (!nvm || !pib) return reply.code(404).send({ error: 'endpoint firmware/PIB not available in archive' });
    return exec(reply, req.params.ip, 'slvfwupgrade', { slvmac: req.params.mac, plcLink: nvm.url, pibLink: pib.url });
  },
);

// --- websocket: live device table ------------------------------------------
async function start() {
  await app.ready();
  const wss = new WebSocketServer({
    server: app.server,
    path: '/ws',
    // Same host / origin / access-key rules as the HTTP API.
    verifyClient: (info, done) => {
      const denied = evaluate({ url: info.req.url ?? '/ws', headers: info.req.headers, remoteAddress: info.req.socket.remoteAddress });
      if (denied) done(false, denied.status, denied.body.error);
      else done(true);
    },
  });
  const broadcast = (type: string, payload: unknown) => {
    const msg = JSON.stringify({ type, payload });
    for (const client of wss.clients) if (client.readyState === client.OPEN) client.send(msg);
  };
  broadcastDevices = () => broadcast('devices', deviceList());
  discovery.on('device', broadcastDevices);
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'devices', payload: deviceList() }));
  });

  discovery.on('error', (e) => app.log.warn({ err: String(e) }, 'discovery error'));
  // Masters we are signed in to stay listed across a restart, shown offline until heard.
  for (const k of history.known()) if (isAuthed(k.ip)) discovery.seed(k.ip, k.mac, k.name, k.fw);

  // DISCOVERY=0 skips the UDP listener (masters are then added by IP); used by the tests.
  if (process.env.DISCOVERY !== '0') discovery.start();

  if (historyEnabled) {
    // Read-only background sampling of signed-in masters. plclinkquality carries
    // the master's own fields plus the endpoint table, so one command per round.
    startSampler({
      store: history,
      intervalMs: HISTORY_INTERVAL_MS,
      targets: () => discovery.list().filter((d) => d.isMaster && isAuthed(d.ip)).map((d) => d.ip),
      read: async (ip) => {
        const res = await sendCommand(ip, 'plclinkquality', {}, getToken(ip), { ...controlOpts(), retries: 1, timeoutMs: 5000 });
        return commandFailure(res) ? null : res.json;
      },
      log: (m) => app.log.info(m),
    });
  }

  await app.listen({ port: PORT, host: HOST });
  app.log.info(`EtherMagic Dashboard on http://localhost:${PORT} (bound to ${HOST})  (firmware archive: ${catalog.dir})`);
  if (boundToLocalhost) {
    app.log.info('Bound to localhost — not reachable from other devices. Set HOST=0.0.0.0 for LAN access.');
  } else {
    app.log.info(`Reachable from the LAN. Other devices must enter this access key to use the dashboard: ${accessKey()}`);
  }
}

/**
 * Resolves once the server is listening. A host that embeds this module (the
 * desktop app sets EM_EMBEDDED=1) awaits it and reports a failure itself;
 * standalone, a failed start ends the process.
 */
export const ready = start();
ready.catch((e) => {
  app.log.error(e);
  if (process.env.EM_EMBEDDED !== '1') process.exit(1);
});
