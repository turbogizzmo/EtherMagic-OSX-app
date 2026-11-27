/**
 * EtherMagic master simulator — a virtual "switch" + endpoints that speaks the
 * real protocol, so the dashboard can be run and demoed without hardware.
 *
 *   - Emits Ubiquiti discovery beacons to <DISCOVERY_TARGET>:10001 periodically.
 *   - Runs a TLS control server (self-signed) that answers JSON command lines.
 *
 * Env:
 *   SIM_PORT          control TLS port (default 8443)
 *   DISCOVERY_TARGET  where to send beacons (default 127.0.0.1)
 *   SIM_PASSWORD      auth password (default "ubnt")
 */
import tls from 'node:tls';
import dgram from 'node:dgram';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DISCOVERY_PORT, TLV, encodePassword } from '../protocol.js';

const SIM_PORT = Number(process.env.SIM_PORT ?? 8443);
const DISCOVERY_TARGET = process.env.DISCOVERY_TARGET ?? '127.0.0.1';
const SIM_PASSWORD = process.env.SIM_PASSWORD ?? 'ubnt';

// --- fake device state -----------------------------------------------------
interface SimEndpoint {
  slvmac: string;
  name: string;
  poe: number;
  paired: boolean;
  'plc-version': string;
  tx: number;
  rx: number;
  online: boolean;
}

const state = {
  name: 'Garage PLC',
  model: 'ETHERMAGIC-SWITCH',
  mac: '04:18:D6:AA:BB:01',
  fwversion: '1.20.0',
  ble_version: '0.7.0',
  uptime: 184523,
  endpoints: <SimEndpoint[]>[
    { slvmac: '04:18:D6:AA:BB:11', name: 'Office drop', poe: 2, paired: true, 'plc-version': '1.9.0', tx: 486, rx: 512, online: true },
    { slvmac: '04:18:D6:AA:BB:12', name: 'Camera — driveway', poe: 1, paired: true, 'plc-version': '1.9.0', tx: 221, rx: 240, online: true },
    { slvmac: '04:18:D6:AA:BB:13', name: 'Shed AP', poe: 0, paired: true, 'plc-version': '1.8.0', tx: 78, rx: 61, online: true },
  ],
};

let authToken: string | null = null;
// password the firmware stores (XOR-hex encoded, as the app transmits it)
let encodedPw = encodePassword(SIM_PASSWORD);

// jitter link rates so the dashboard shows live movement
setInterval(() => {
  for (const e of state.endpoints) {
    if (!e.online) continue;
    const j = () => Math.max(0, Math.round((Math.random() - 0.5) * 40));
    e.tx = Math.min(600, Math.max(0, e.tx + j()));
    e.rx = Math.min(600, Math.max(0, e.rx + j()));
  }
  state.uptime += 2;
}, 2000);

// --- control command handling ---------------------------------------------
function handle(line: string): object {
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return { status: 'error', error: 'bad json' };
  }
  const cmd = msg.cmd as string;

  if (cmd === 'mstrauth') {
    // app transmits the password XOR-hex encoded; compare in that form
    if (msg.password === encodedPw) {
      authToken = randomUUID();
      return { status: 'Success', authToken };
    }
    return { status: 'Error' };
  }

  // mstrsetpwd on a default/unprovisioned master needs no prior token
  if (cmd === 'mstrsetpwd') {
    encodedPw = msg.password;
    return { status: 'Success' };
  }

  if (cmd === 'plclinkquality') {
    return { status: 'ok', endpoints: state.endpoints.map((e) => ({ slvmac: e.slvmac, tx: e.tx, rx: e.rx })) };
  }

  // all other commands require a valid token
  if (!authToken || msg.authToken !== authToken) return { status: 'error', error: 'unauthorized' };

  const ep = (mac: string) => state.endpoints.find((e) => e.slvmac === mac);

  switch (cmd) {
    case 'mstrinfo':
      return {
        status: 'ok',
        name: state.name,
        model: state.model,
        mac: state.mac,
        fwversion: state.fwversion,
        ble_version: state.ble_version,
        uptime: state.uptime,
        endpoints: state.endpoints,
      };
    case 'mstrsetname':
      state.name = msg.name;
      return { status: 'ok' };
    case 'mstrlocate':
    case 'mstrreset':
    case 'mstrpair':
      return { status: 'ok' };
    case 'mstrfactory':
      return { status: 'ok', note: 'factory reset (simulated)' };
    case 'mstrfwupgrade':
    case 'mstrbtupgrade':
      return { status: 'ok', note: `upgrade started (simulated) from ${msg['img-link']}` };
    case 'slvgetpairstatus': {
      const e = ep(msg.slvmac);
      return e ? { status: 'ok', slvmac: e.slvmac, paired: e.paired } : { status: 'error', error: 'unknown endpoint' };
    }
    case 'slvsetname': {
      const e = ep(msg.slvmac);
      if (e) e.name = msg.name;
      return { status: 'ok' };
    }
    case 'slvsetpoe': {
      const e = ep(msg.slvmac);
      if (e) e.poe = msg.poe;
      return { status: 'ok' };
    }
    case 'slvlocate':
    case 'slvreset':
      return { status: 'ok' };
    case 'slvfactory': {
      const e = ep(msg.slvmac);
      if (e) e.paired = false;
      return { status: 'ok' };
    }
    case 'slvallledon':
    case 'slvallledoff':
      return { status: 'ok' };
    case 'slvfwupgrade':
    case 'slvfwupgradeall':
      return { status: 'ok', note: 'endpoint upgrade started (simulated)' };
    default:
      return { status: 'error', error: `unknown cmd ${cmd}` };
  }
}

// --- TLS control server ----------------------------------------------------
const certDir = import.meta.dirname;
const server = tls.createServer(
  {
    cert: fs.readFileSync(path.join(certDir, 'sim-cert.pem')),
    key: fs.readFileSync(path.join(certDir, 'sim-key.pem')),
  },
  (socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) socket.write(JSON.stringify(handle(line)) + '\n');
      }
    });
    socket.on('error', () => {});
  },
);
server.listen(SIM_PORT, () => {
  console.log(`[sim] control (TLS) listening on :${SIM_PORT}  password="${SIM_PASSWORD}"`);
});

// --- discovery beacon emitter ----------------------------------------------
function encodeBeacon(): Buffer {
  const tlvs: Buffer[] = [];
  const addStr = (type: number, s: string) => {
    const v = Buffer.from(s, 'utf8');
    const h = Buffer.alloc(3);
    h[0] = type;
    h.writeUInt16BE(v.length, 1);
    tlvs.push(Buffer.concat([h, v]));
  };
  const addBytes = (type: number, v: Buffer) => {
    const h = Buffer.alloc(3);
    h[0] = type;
    h.writeUInt16BE(v.length, 1);
    tlvs.push(Buffer.concat([h, v]));
  };
  const macBytes = (mac: string) => Buffer.from(mac.split(':').map((x) => parseInt(x, 16)));

  addBytes(TLV.HWADDR, macBytes(state.mac));
  addBytes(TLV.IPINFO, Buffer.concat([macBytes(state.mac), Buffer.from([127, 0, 0, 1])]));
  addStr(TLV.HOSTNAME, state.name);
  addStr(TLV.PLATFORM, 'ETHERMAGIC-SWITCH');
  addStr(TLV.MODEL, 'ETHERMAGIC-SWITCH');
  addStr(TLV.PLATFORM_FULL, 'EtherMagic Switch');
  addStr(TLV.FWVERSION, state.fwversion);
  addBytes(TLV.IS_DEFAULT_PASSWORD, Buffer.from([0]));

  const body = Buffer.concat(tlvs);
  const header = Buffer.alloc(4);
  header[0] = 1; // version
  header[1] = 0;
  header.writeUInt16BE(body.length, 2);
  return Buffer.concat([header, body]);
}

const beaconSock = dgram.createSocket('udp4');
function sendBeacon() {
  const b = encodeBeacon();
  beaconSock.send(b, 0, b.length, DISCOVERY_PORT, DISCOVERY_TARGET, () => {});
}
beaconSock.bind(() => {
  setInterval(sendBeacon, 3000);
  sendBeacon();
  console.log(`[sim] emitting discovery beacons to ${DISCOVERY_TARGET}:${DISCOVERY_PORT}`);
});

process.on('SIGINT', () => process.exit(0));
