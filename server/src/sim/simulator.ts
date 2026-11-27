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
 *   SIM_BEACONS       set 0 to send no discovery beacons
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
// Field names and shapes mirror what a real master (fw 1.22) returns, so the
// dashboard exercises the same parsing it uses against hardware.
interface SimEndpoint {
  id: number;
  mac: string;
  name: string;
  poe: number; // volts, as the real master reports it: 0 / 24 / 48
  sw_ver: string;
  txphyrate: number;
  rxphyrate: number;
  txsnr: number;
  rxsnr: number;
  estatus: 'On' | 'Off';
  espeed: string;
  eduplex: string;
}

const PLC_VERSION = 'MAC-QCA7500-2.2.1.770-00-20160307-CS';
const HW_VER = 'PLC_POE_SLV: BOM1: 113-00464-07 BOM2: 113-00467-02';

const state = {
  name: 'Garage PLC',
  model: 'ETHERMAGIC-SWITCH',
  mac: '04:18:D6:AA:BB:01',
  ble_mac: '04:18:d6:aa:bb:02',
  fwversion: '1.20',
  ble_version: '0.7',
  uptime: 184523,
  endpoints: <SimEndpoint[]>[
    { id: 2, mac: '04:18:D6:AA:BB:11', name: 'Office drop', poe: 48, sw_ver: '1.10', txphyrate: 486, rxphyrate: 512, txsnr: 28, rxsnr: 27, estatus: 'On', espeed: '1000', eduplex: 'Full' },
    { id: 3, mac: '04:18:D6:AA:BB:12', name: 'Camera — driveway', poe: 24, sw_ver: '1.9', txphyrate: 221, rxphyrate: 240, txsnr: 17, rxsnr: 16, estatus: 'On', espeed: '100', eduplex: 'Full' },
    { id: 4, mac: '04:18:D6:AA:BB:13', name: 'Shed AP', poe: 0, sw_ver: '1.8', txphyrate: 78, rxphyrate: 61, txsnr: 7, rxsnr: 5, estatus: 'Off', espeed: '10', eduplex: 'Half' },
  ],
};

let authToken: string | null = null;
// password the firmware stores (XOR-hex encoded, as the app transmits it)
let encodedPw = encodePassword(SIM_PASSWORD);

// jitter link rates and SNR so the dashboard shows live movement
setInterval(() => {
  const j = (span: number) => Math.round((Math.random() - 0.5) * span);
  for (const e of state.endpoints) {
    e.txphyrate = Math.min(600, Math.max(1, e.txphyrate + j(30)));
    e.rxphyrate = Math.min(600, Math.max(1, e.rxphyrate + j(30)));
    e.txsnr = Math.min(40, Math.max(1, e.txsnr + j(2)));
    e.rxsnr = Math.min(40, Math.max(1, e.rxsnr + j(2)));
  }
  state.uptime += 2;
}, 2000);

/** Master fields, as both mstrinfo and plclinkquality return them. */
function masterFields() {
  return {
    medium_time: '0.00',
    name: state.name,
    fw_version: state.fwversion,
    ip_mode: 'dhcp',
    uptime: state.uptime,
    ble_mac: state.ble_mac,
    estatus: 'On',
    defaultpasswd: '0',
    bomrev: '23',
    ble_version: state.ble_version,
    eduplex: 'Full',
    espeed: '1000',
    ip: '127.0.0.1',
    mac: state.mac,
    plc_zone: 'NA',
    plc_version: PLC_VERSION,
    status: 'Success',
  };
}

const OK = { status: 'Success' };
const fail = (error: string) => ({ status: 'Error', error });

// --- control command handling ---------------------------------------------
function handle(line: string): object {
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return fail('bad json');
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

  // plclinkquality carries no auth token on the real protocol
  if (cmd === 'plclinkquality') {
    return {
      ...masterFields(),
      slv_table: state.endpoints.map((e) => ({
        ...e,
        plc_version: PLC_VERSION,
        hw_ver: HW_VER,
        attached_device_mac: '',
        total_packets: '0',
        ble_version: '0.0.1',
        fw_upgrading: 0,
        uptime: 0,
      })),
    };
  }

  // all other commands require a valid token
  if (!authToken || msg.authToken !== authToken) return fail('unauthorized');

  const ep = (mac: string) => state.endpoints.find((e) => e.mac === mac);
  /** run fn on the addressed endpoint, or report it unknown */
  const onEp = (fn: (e: SimEndpoint) => void) => {
    const e = ep(msg.slvmac);
    if (!e) return fail('unknown endpoint');
    fn(e);
    return OK;
  };

  switch (cmd) {
    case 'mstrinfo':
      return masterFields();
    case 'mstrsetpwd':
      encodedPw = msg.password;
      return OK;
    case 'mstrsetname':
      state.name = msg.name;
      return OK;
    case 'mstrlocate':
    case 'mstrreset':
    case 'mstrpair':
      return OK;
    case 'mstrfactory':
      return { ...OK, note: 'factory reset (simulated)' };
    case 'mstrfwupgrade':
    case 'mstrbtupgrade':
      return { ...OK, note: `upgrade started (simulated) from ${msg['img-link']}` };
    case 'slvgetpairstatus':
      return ep(msg.slvmac) ? { ...OK, avln_status: 1 } : fail('unknown endpoint');
    case 'slvsetname':
      return onEp((e) => (e.name = msg.name));
    case 'slvsetpoe':
      // command code 0/1/2 -> reported volts 0/24/48
      return [0, 1, 2].includes(msg.poe) ? onEp((e) => (e.poe = msg.poe * 24)) : fail('bad poe value');
    case 'slvlocate':
    case 'slvreset':
    case 'slvallledon':
    case 'slvallledoff':
      return onEp(() => {});
    case 'slvfactory':
      // a factory-reset endpoint leaves the master's table until re-paired
      return onEp((e) => state.endpoints.splice(state.endpoints.indexOf(e), 1));
    case 'slvfwupgrade':
      return ep(msg.slvmac) ? { ...OK, note: 'endpoint upgrade started (simulated)' } : fail('unknown endpoint');
    case 'slvfwupgradeall':
      return { ...OK, note: 'endpoint upgrade started (simulated)' };
    default:
      return fail(`unknown cmd ${cmd}`);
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
// SIM_BEACONS=0 keeps the simulator quiet on the network (used by the tests).
if (process.env.SIM_BEACONS !== '0') {
  beaconSock.bind(() => {
    setInterval(sendBeacon, 3000);
    sendBeacon();
    console.log(`[sim] emitting discovery beacons to ${DISCOVERY_TARGET}:${DISCOVERY_PORT}`);
  });
}

process.on('SIGINT', () => process.exit(0));
