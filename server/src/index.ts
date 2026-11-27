/**
 * EtherMagic Dashboard server: discovery + control API + firmware host + WS.
 */
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { WebSocketServer } from 'ws';
import fs from 'node:fs';
import path from 'node:path';
import { DiscoveryService } from './discovery.js';
import { sendCommand, authenticate, type SendOptions } from './control.js';
import { loadCatalog, lanAddress } from './firmware.js';
import {
  setToken,
  getToken,
  clearToken,
  isAuthed,
  normalizeInfo,
  normalizeSlaveTable,
} from './masters.js';
import { Poe, type Cmd, type CmdParams } from './protocol.js';

const PORT = Number(process.env.PORT ?? 4000);
// Bind to localhost by default so the dashboard isn't exposed on the LAN.
// Set HOST=0.0.0.0 to reach it from other devices OR to flash firmware (the
// master must be able to pull images from this host's /fw server).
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

// --- firmware file host: masters pull images from here ---------------------
if (fs.existsSync(catalog.dir)) {
  app.register(fastifyStatic, { root: catalog.dir, prefix: '/fw/', decorateReply: false });
}

// --- serve the built web app in production ---------------------------------
const webDist = path.resolve(import.meta.dirname, '../../web/dist');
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
async function cmd(ip: string, c: Cmd, params: CmdParams = {}) {
  return sendCommand(ip, c, params, getToken(ip), controlOpts());
}

// --- discovery -------------------------------------------------------------
app.get('/api/health', async () => ({ ok: true, firmwareDir: catalog.dir, lan: lanAddress() }));

app.get('/api/devices', async () => {
  return discovery.list().map((d) => ({ ...d, authed: isAuthed(d.ip) }));
});

app.post('/api/discover/probe', async () => {
  discovery.probe();
  return { ok: true };
});

app.post<{ Body: { ip: string } }>('/api/discover/manual', async (req) => {
  discovery.addManual(req.body.ip);
  return { ok: true };
});

// --- auth ------------------------------------------------------------------
app.post<{ Params: { ip: string }; Body: { password: string } }>(
  '/api/masters/:ip/auth',
  async (req, reply) => {
    const { ip } = req.params;
    const token = await authenticate(ip, req.body.password, controlOpts());
    if (!token) return reply.code(401).send({ ok: false, error: 'authentication failed' });
    setToken(ip, token);
    return { ok: true };
  },
);

app.post<{ Params: { ip: string } }>('/api/masters/:ip/logout', async (req) => {
  clearToken(req.params.ip);
  return { ok: true };
});

// First-time setup for a factory-default master: it has no password yet, so we
// set one (mstrsetpwd, no prior token) then authenticate with it.
app.post<{ Params: { ip: string }; Body: { password: string } }>(
  '/api/masters/:ip/setup',
  async (req, reply) => {
    const { ip } = req.params;
    const { password } = req.body;
    if (!password) return reply.code(400).send({ ok: false, error: 'password required' });
    const set = await sendCommand<Record<string, any>>(ip, 'mstrsetpwd', { password }, '', controlOpts());
    if (process.env.DEBUG_AUTH) app.log.info(`[setup] ${ip} mstrsetpwd raw=${JSON.stringify(set.raw)} err=${set.error ?? ''}`);
    const status = String(set.json?.status ?? '').toLowerCase();
    if (!set.ok || (status && status !== 'success' && status !== 'ok')) {
      return reply.code(502).send({ ok: false, error: set.error || `device returned: ${set.raw || 'no response'}` });
    }
    const token = await authenticate(ip, password, controlOpts());
    if (!token) return reply.code(502).send({ ok: false, error: 'password set, but authentication afterward failed' });
    setToken(ip, token);
    return { ok: true };
  },
);

// --- monitor ---------------------------------------------------------------
app.get<{ Params: { ip: string } }>('/api/masters/:ip/info', async (req, reply) => {
  const { ip } = req.params;
  if (!isAuthed(ip)) return reply.code(401).send({ error: 'not authenticated' });
  const res = await cmd(ip, 'mstrinfo');
  if (!res.ok) return reply.code(502).send({ error: res.error });
  const info = normalizeInfo(res.json);
  // Endpoints live in plclinkquality's slv_table, not mstrinfo.
  const lq = await cmd(ip, 'plclinkquality');
  if (lq.ok && lq.json) info.endpoints = normalizeSlaveTable(lq.json);
  return { info, raw: res.json ?? res.raw, linkRaw: lq.json };
});

app.get<{ Params: { ip: string } }>('/api/masters/:ip/linkquality', async (req, reply) => {
  const { ip } = req.params;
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

// --- control: master -------------------------------------------------------
function guard(req: any, reply: any): boolean {
  if (!isAuthed(req.params.ip)) {
    reply.code(401).send({ error: 'not authenticated' });
    return false;
  }
  return true;
}

/** Firmware flashing needs the master to reach our /fw server over the LAN. */
function firmwareBlocked(reply: any): boolean {
  if (boundToLocalhost) {
    reply.code(409).send({
      error: 'Server is bound to localhost, so the master cannot reach the firmware images. Restart with HOST=0.0.0.0 to flash firmware.',
    });
    return true;
  }
  return false;
}

app.post<{ Params: { ip: string }; Body: { name: string } }>(
  '/api/masters/:ip/name',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    return cmd(req.params.ip, 'mstrsetname', { name: req.body.name });
  },
);

app.post<{ Params: { ip: string } }>('/api/masters/:ip/locate', async (req, reply) => {
  if (!guard(req, reply)) return;
  return cmd(req.params.ip, 'mstrlocate');
});

app.post<{ Params: { ip: string } }>('/api/masters/:ip/reset', async (req, reply) => {
  if (!guard(req, reply)) return;
  return cmd(req.params.ip, 'mstrreset');
});

app.post<{ Params: { ip: string }; Body: { confirm?: string } }>(
  '/api/masters/:ip/factory',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    if (req.body?.confirm !== 'FACTORY') return reply.code(400).send({ error: 'confirmation required' });
    return cmd(req.params.ip, 'mstrfactory');
  },
);

app.post<{ Params: { ip: string } }>('/api/masters/:ip/pair', async (req, reply) => {
  if (!guard(req, reply)) return;
  return cmd(req.params.ip, 'mstrpair');
});

app.post<{ Params: { ip: string }; Body: { password: string } }>(
  '/api/masters/:ip/password',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    return cmd(req.params.ip, 'mstrsetpwd', { password: req.body.password });
  },
);

app.post<{ Params: { ip: string }; Body: { on: boolean } }>(
  '/api/masters/:ip/leds',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    // All-LED on/off is addressed per endpoint; apply across known endpoints.
    return cmd(req.params.ip, req.body.on ? 'slvallledon' : 'slvallledoff', {});
  },
);

// --- control: endpoints ----------------------------------------------------
app.post<{ Params: { ip: string; mac: string }; Body: { name: string } }>(
  '/api/masters/:ip/endpoints/:mac/name',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    return cmd(req.params.ip, 'slvsetname', { slvmac: req.params.mac, name: req.body.name });
  },
);

app.post<{ Params: { ip: string; mac: string }; Body: { poe: number } }>(
  '/api/masters/:ip/endpoints/:mac/poe',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    const poe = [Poe.OFF, Poe.V24, Poe.V48].includes(req.body.poe as any) ? (req.body.poe as any) : Poe.OFF;
    return cmd(req.params.ip, 'slvsetpoe', { slvmac: req.params.mac, poe });
  },
);

app.post<{ Params: { ip: string; mac: string } }>(
  '/api/masters/:ip/endpoints/:mac/locate',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    return cmd(req.params.ip, 'slvlocate', { slvmac: req.params.mac });
  },
);

app.post<{ Params: { ip: string; mac: string } }>(
  '/api/masters/:ip/endpoints/:mac/reset',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    return cmd(req.params.ip, 'slvreset', { slvmac: req.params.mac });
  },
);

app.post<{ Params: { ip: string; mac: string }; Body: { confirm?: string } }>(
  '/api/masters/:ip/endpoints/:mac/factory',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    if (req.body?.confirm !== 'FACTORY') return reply.code(400).send({ error: 'confirmation required' });
    return cmd(req.params.ip, 'slvfactory', { slvmac: req.params.mac });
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

function imageUrl(product: string): { url: string; md5: string } | null {
  const img = catalog.latest[product];
  if (!img || !img.exists) return null;
  return { url: `http://${lanAddress()}:${PORT}${img.urlPath}`, md5: img.md5 };
}

app.post<{ Params: { ip: string }; Body: { confirm?: string } }>(
  '/api/masters/:ip/fwupgrade',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    if (req.body?.confirm !== 'UPGRADE') return reply.code(400).send({ error: 'confirmation required' });
    if (firmwareBlocked(reply)) return;
    const img = imageUrl('ethermagic-switch-kernel');
    if (!img) return reply.code(404).send({ error: 'switch firmware image not available in archive' });
    return cmd(req.params.ip, 'mstrfwupgrade', { imgLink: img.url, md5sum: img.md5 });
  },
);

app.post<{ Params: { ip: string }; Body: { confirm?: string } }>(
  '/api/masters/:ip/btupgrade',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    if (req.body?.confirm !== 'UPGRADE') return reply.code(400).send({ error: 'confirmation required' });
    if (firmwareBlocked(reply)) return;
    const img = imageUrl('ethermagic-switch-ble');
    if (!img) return reply.code(404).send({ error: 'switch BLE firmware not available in archive' });
    return cmd(req.params.ip, 'mstrbtupgrade', { imgLink: img.url, md5sum: img.md5 });
  },
);

app.post<{ Params: { ip: string }; Body: { region: 'na' | 'eu'; confirm?: string } }>(
  '/api/masters/:ip/endpoints/upgradeall',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    if (req.body?.confirm !== 'UPGRADE') return reply.code(400).send({ error: 'confirmation required' });
    if (firmwareBlocked(reply)) return;
    const nvm = imageUrl('ethermagic-endpoint-plc-fw');
    const pib = imageUrl(req.body.region === 'eu' ? 'ethermagic-endpoint-plc-eu-pib' : 'ethermagic-endpoint-plc-na-pib');
    if (!nvm || !pib) return reply.code(404).send({ error: 'endpoint firmware/PIB not available in archive' });
    const ver = catalog.latest['ethermagic-endpoint-plc-fw']?.version;
    return cmd(req.params.ip, 'slvfwupgradeall', { plcVersion: ver, plcLink: nvm.url, pibLink: pib.url });
  },
);

app.post<{ Params: { ip: string; mac: string }; Body: { region: 'na' | 'eu'; confirm?: string } }>(
  '/api/masters/:ip/endpoints/:mac/fwupgrade',
  async (req, reply) => {
    if (!guard(req, reply)) return;
    if (req.body?.confirm !== 'UPGRADE') return reply.code(400).send({ error: 'confirmation required' });
    if (firmwareBlocked(reply)) return;
    const nvm = imageUrl('ethermagic-endpoint-plc-fw');
    const pib = imageUrl(req.body.region === 'eu' ? 'ethermagic-endpoint-plc-eu-pib' : 'ethermagic-endpoint-plc-na-pib');
    if (!nvm || !pib) return reply.code(404).send({ error: 'endpoint firmware/PIB not available in archive' });
    return cmd(req.params.ip, 'slvfwupgrade', { slvmac: req.params.mac, plcLink: nvm.url, pibLink: pib.url });
  },
);

// --- websocket: live device table ------------------------------------------
async function start() {
  await app.ready();
  const wss = new WebSocketServer({ server: app.server, path: '/ws' });
  const broadcast = (type: string, payload: unknown) => {
    const msg = JSON.stringify({ type, payload });
    for (const client of wss.clients) if (client.readyState === client.OPEN) client.send(msg);
  };
  discovery.on('device', () => broadcast('devices', discovery.list().map((d) => ({ ...d, authed: isAuthed(d.ip) }))));
  discovery.on('removed', () => broadcast('devices', discovery.list().map((d) => ({ ...d, authed: isAuthed(d.ip) }))));
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'devices', payload: discovery.list().map((d) => ({ ...d, authed: isAuthed(d.ip) })) }));
  });

  discovery.on('error', (e) => app.log.warn({ err: String(e) }, 'discovery error'));
  discovery.start();

  await app.listen({ port: PORT, host: HOST });
  app.log.info(`EtherMagic Dashboard on http://localhost:${PORT} (bound to ${HOST})  (firmware archive: ${catalog.dir})`);
  if (boundToLocalhost) {
    app.log.info('Bound to localhost — not reachable from other devices. Set HOST=0.0.0.0 for LAN access or to flash firmware.');
  }
}

start().catch((e) => {
  app.log.error(e);
  process.exit(1);
});
