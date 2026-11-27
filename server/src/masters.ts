/**
 * In-memory master session store (auth tokens) + normalization of the
 * mstrinfo / plclinkquality / slvgetpairstatus responses into a stable shape
 * the UI can rely on, regardless of minor firmware field-name differences.
 */
import fs from 'node:fs';
import path from 'node:path';
import { linkQualityStatus, snrQuality } from './protocol.js';

// Persist device session tokens so a server restart doesn't log the user out.
// (These are the user's own LAN-device tokens; the file is gitignored.)
const STORE = process.env.SESSIONS_FILE ?? path.join(import.meta.dirname, '..', '.sessions.json');
const tokens = new Map<string, string>();
try {
  const j = JSON.parse(fs.readFileSync(STORE, 'utf8'));
  for (const [k, v] of Object.entries(j)) tokens.set(k, v as string);
} catch {
  /* no stored sessions yet */
}
try {
  fs.chmodSync(STORE, 0o600); // tighten a file written by an older version
} catch {
  /* nothing stored yet */
}
function persist(): void {
  try {
    // Device session tokens: readable by the owner only.
    fs.writeFileSync(STORE, JSON.stringify(Object.fromEntries(tokens)), { mode: 0o600 });
    fs.chmodSync(STORE, 0o600);
  } catch {
    /* best effort */
  }
}

export function setToken(ip: string, token: string): void {
  tokens.set(ip, token);
  persist();
}
export function getToken(ip: string): string | undefined {
  return tokens.get(ip);
}
export function clearToken(ip: string): void {
  tokens.delete(ip);
  persist();
}
export function isAuthed(ip: string): boolean {
  return tokens.has(ip);
}

export interface Endpoint {
  mac: string;
  name?: string;
  poe?: number; // command code: 0 off, 1 24V, 2 48V
  poeVolts?: number; // reported voltage: 0 / 24 / 48
  paired?: boolean;
  firmware?: string; // PLC sw_ver
  pibVersion?: string;
  plcVersion?: string;
  hwVer?: string;
  linkTx?: number; // txphyrate (Mbps)
  linkRx?: number; // rxphyrate (Mbps)
  txSnr?: number;
  rxSnr?: number;
  snr?: number; // worst-direction SNR (dB), the basis for linkQuality
  linkQuality?: string;
  ethStatus?: string;
  ethSpeed?: string;
  ethDuplex?: string;
  fwUpgrading?: boolean;
  /** MAC of the device plugged into the endpoint's Ethernet port, when the master knows it */
  attachedMac?: string;
  totalPackets?: number;
  bleVersion?: string;
  uptimeSeconds?: number;
  online?: boolean;
  id?: number;
  raw?: unknown;
}

/**
 * Endpoints as the real master reports them: in plclinkquality's `slv_table`.
 * PoE there is a voltage (0/24/48); the slvsetpoe command wants volts/24.
 */
export function normalizeSlaveTable(raw: any): Endpoint[] {
  const rows: any[] = raw?.slv_table ?? raw?.slvtable ?? raw?.slaves ?? [];
  if (!Array.isArray(rows)) return [];
  return rows.map((e) => {
    const tx = num(firstKey(e, ['txphyrate', 'txrate', 'tx']));
    const rx = num(firstKey(e, ['rxphyrate', 'rxrate', 'rx']));
    const txSnr = num(firstKey(e, ['txsnr']));
    const rxSnr = num(firstKey(e, ['rxsnr']));
    const snr = txSnr !== undefined && rxSnr !== undefined ? Math.min(txSnr, rxSnr) : (txSnr ?? rxSnr);
    const quality =
      snr !== undefined
        ? snrQuality(snr)
        : tx !== undefined && rx !== undefined
          ? linkQualityStatus(tx, rx)
          : undefined;
    const volts = num(firstKey(e, ['poe', 'poe_volt'])) ?? 0;
    return {
      mac: firstKey<string>(e, ['mac', 'slvmac', 'hwaddr']) ?? '',
      name: firstKey<string>(e, ['name', 'device_name']),
      poeVolts: volts,
      poe: Math.round(volts / 24), // 0/24/48 -> 0/1/2 command code
      // Anything in the master's slv_table has joined its powerline network.
      paired: true,
      firmware: firstKey<string>(e, ['sw_ver', 'plc-version']),
      plcVersion: firstKey<string>(e, ['plc_version']),
      hwVer: firstKey<string>(e, ['hw_ver']),
      linkTx: tx,
      linkRx: rx,
      txSnr,
      rxSnr,
      snr,
      linkQuality: quality,
      ethStatus: firstKey<string>(e, ['estatus']),
      ethSpeed: firstKey<string>(e, ['espeed']),
      ethDuplex: firstKey<string>(e, ['eduplex']),
      fwUpgrading: num(firstKey(e, ['fw_upgrading'])) === 1,
      attachedMac: firstKey<string>(e, ['attached_device_mac'])?.trim() || undefined,
      totalPackets: num(firstKey(e, ['total_packets'])),
      bleVersion: firstKey<string>(e, ['ble_version']),
      uptimeSeconds: num(firstKey(e, ['uptime'])),
      // Listed but carrying no PHY rate in either direction = no live powerline link.
      online: (tx ?? 0) > 0 || (rx ?? 0) > 0,
      id: num(firstKey(e, ['id'])),
      raw: e,
    };
  });
}

export interface MasterInfo {
  name?: string;
  model?: string;
  firmware?: string;
  bleFirmware?: string;
  mac?: string;
  bleMac?: string;
  uptimeSeconds?: number;
  region?: string; // plc_zone, e.g. NA / EU
  ipMode?: string;
  plcVersion?: string;
  /** board revision (bomrev) */
  hwRev?: string;
  ethStatus?: string;
  ethSpeed?: string;
  ethDuplex?: string;
  hasPassword?: boolean;
  endpoints: Endpoint[];
  raw: unknown;
}

function num(v: unknown): number | undefined {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v))) return Number(v);
  return undefined;
}

function firstKey<T = unknown>(o: Record<string, any>, keys: string[]): T | undefined {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k] as T;
  return undefined;
}

/** Normalize a raw mstrinfo JSON payload into MasterInfo (defensive about shapes). */
export function normalizeInfo(raw: any): MasterInfo {
  const o = raw ?? {};
  const rawEndpoints: any[] =
    firstKey<any[]>(o, ['endpoints', 'slaves', 'slvs', 'slv', 'devices', 'slave']) ?? [];

  const endpoints: Endpoint[] = (Array.isArray(rawEndpoints) ? rawEndpoints : []).map((e) =>
    normalizeEndpoint(e),
  );

  const defaultpw = firstKey<string>(o, ['defaultpasswd', 'defaultPassword']);
  return {
    name: firstKey<string>(o, ['name', 'hostname', 'mstrname']),
    model: firstKey<string>(o, ['model', 'platform']),
    firmware: firstKey<string>(o, ['fw_version', 'fwversion', 'firmware', 'fw', 'version', 'mstr-version']),
    bleFirmware: firstKey<string>(o, ['ble_version', 'bleversion', 'bt-version']),
    mac: firstKey<string>(o, ['mac', 'hwaddr', 'mstrmac']),
    bleMac: firstKey<string>(o, ['ble_mac', 'btmac']),
    uptimeSeconds: num(firstKey(o, ['uptime', 'uptimeSeconds'])),
    region: firstKey<string>(o, ['plc_zone', 'plczone', 'region']),
    ipMode: firstKey<string>(o, ['ip_mode', 'addressMode']),
    plcVersion: firstKey<string>(o, ['plc_version', 'plcversion']),
    hwRev: firstKey<string>(o, ['bomrev']),
    ethStatus: firstKey<string>(o, ['estatus', 'eth_status']),
    ethSpeed: firstKey<string>(o, ['espeed', 'eth_speed']),
    ethDuplex: firstKey<string>(o, ['eduplex', 'eth_duplex']),
    hasPassword: defaultpw === undefined ? undefined : defaultpw === '0',
    endpoints,
    raw,
  };
}

export function normalizeEndpoint(e: any): Endpoint {
  const o = e ?? {};
  const tx = num(firstKey(o, ['tx', 'txrate', 'tx_rate', 'linkTx', 'txbps']));
  const rx = num(firstKey(o, ['rx', 'rxrate', 'rx_rate', 'linkRx', 'rxbps']));
  return {
    mac: firstKey<string>(o, ['slvmac', 'mac', 'hwaddr', 'bt_mac_address']) ?? '',
    name: firstKey<string>(o, ['name', 'hostname', 'device_name']),
    poe: num(firstKey(o, ['poe', 'poe_mode', 'poe_volt'])),
    paired: toBool(firstKey(o, ['paired', 'pairstatus', 'pair_status', 'pair'])),
    firmware: firstKey<string>(o, ['plc_version', 'plc-version', 'plcversion', 'fwversion', 'firmware']),
    pibVersion: firstKey<string>(o, ['pib-version', 'pibversion', 'pib_version']),
    linkTx: tx,
    linkRx: rx,
    linkQuality: tx !== undefined && rx !== undefined ? linkQualityStatus(tx, rx) : undefined,
    online: toBool(firstKey(o, ['online', 'connected'])) ?? true,
    raw: e,
  };
}

function toBool(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return ['1', 'true', 'yes', 'paired', 'online'].includes(v.toLowerCase());
  return undefined;
}
