/**
 * EtherMagic / UniFi PLC wire protocol.
 *
 * Reverse-engineered from the decompiled legacy Android app
 * (com.ubnt.plc.util.clientsocket.Packet, DiscoveryPacket, TCPClient).
 *
 * Two channels:
 *   1. UDP discovery  — Ubiquiti TLV beacon protocol on port 10001.
 *   2. TLS control    — one JSON command line -> one JSON response line, on
 *                       the master's port 443 (self-signed cert, trust-all).
 *                       Legacy non-TLS fallback was plain TCP on 8080.
 */

// ---------------------------------------------------------------------------
// Control channel
// ---------------------------------------------------------------------------

export const CONTROL_TLS_PORT = 443;
export const CONTROL_PLAIN_PORT = 8080;

/** plclinkquality returns a large payload; app used a 17408-byte read buffer. */
export const MAX_BEACON_LENGTH = 17408;

/** Exact command strings the master's daemon understands (from Packet.CmdType). */
export type Cmd =
  | 'mstrpair'
  | 'plclinkquality'
  | 'slvreset'
  | 'slvfactory'
  | 'slvlocate'
  | 'slvsetpoe'
  | 'mstrreset'
  | 'mstrfactory'
  | 'mstrlocate'
  | 'mstrinfo'
  | 'mstrsetname'
  | 'mstrfwupgrade'
  | 'slvsetname'
  | 'slvfwupgrade'
  | 'slvgetpairstatus'
  | 'mstrbtupgrade'
  | 'slvallledon'
  | 'slvallledoff'
  | 'mstrsetpwd'
  | 'mstrauth'
  | 'slvfwupgradeall';

/** PoE values as sent in the `poe` field of slvsetpoe (ints, per Packet.java). */
export const Poe = { OFF: 0, V24: 1, V48: 2 } as const;
export type PoeValue = (typeof Poe)[keyof typeof Poe];

/**
 * Password obfuscation the firmware expects for mstrauth / mstrsetpwd.
 * Repeating-key XOR with "magics", emitted as lowercase hex.
 * Mirrors ByteUtils.encryptDecrypt(). e.g. "ubnt" -> "1803091d".
 */
const PW_KEY = 'magics';
export function encodePassword(pw: string): string {
  let out = '';
  for (let i = 0; i < pw.length; i++) {
    const b = pw.charCodeAt(i) ^ PW_KEY.charCodeAt(i % PW_KEY.length);
    out += (b & 0xff).toString(16).padStart(2, '0');
  }
  return out;
}

export interface CmdParams {
  /** endpoint (slave) MAC, for slv* commands */
  slvmac?: string;
  /** human name, for *setname */
  name?: string;
  /** password, for mstrauth / mstrsetpwd */
  password?: string;
  /** PoE setting, for slvsetpoe */
  poe?: PoeValue;
  /** firmware image URL (master/BT upgrade) */
  imgLink?: string;
  /** md5 of the firmware image */
  md5sum?: string;
  /** PLC firmware (.nvm) URL, for slv upgrades */
  plcLink?: string;
  /** PLC PIB (.pib) URL, for slv upgrades */
  pibLink?: string;
  /** target PLC version string, for slvfwupgradeall */
  plcVersion?: string;
  /** optional BLE version hint accepted by mstrinfo */
  bleVersion?: string;
}

/**
 * Build the JSON command string sent over the control socket.
 * Mirrors Packet.getCmdStr(): the server reads one line, so we append '\n'
 * at the transport layer, not here.
 */
export function buildCommand(cmd: Cmd, params: CmdParams = {}, authToken?: string): string {
  const o: Record<string, unknown> = { cmd };

  // Every command except mstrauth / plclinkquality carries the auth token.
  if (cmd !== 'mstrauth' && cmd !== 'plclinkquality') {
    o.authToken = authToken ?? '';
  }

  switch (cmd) {
    case 'slvreset':
    case 'slvfactory':
    case 'slvlocate':
    case 'slvgetpairstatus':
    case 'slvallledon':
    case 'slvallledoff':
      o.slvmac = params.slvmac;
      break;
    case 'slvsetpoe':
      o.slvmac = params.slvmac;
      o.poe = params.poe ?? Poe.OFF;
      break;
    case 'mstrsetname':
      o.name = params.name;
      break;
    case 'mstrsetpwd':
      o.password = encodePassword(params.password ?? '');
      break;
    case 'mstrauth':
      o.password = encodePassword(params.password ?? '');
      break;
    case 'mstrinfo':
      if (params.bleVersion) o.ble_version = params.bleVersion;
      break;
    case 'mstrfwupgrade':
    case 'mstrbtupgrade':
      o['img-link'] = params.imgLink;
      o.md5sum = params.md5sum;
      break;
    case 'slvfwupgradeall':
      o['plc-version'] = params.plcVersion;
      o['plc-link'] = params.plcLink;
      o['pib-link'] = params.pibLink;
      break;
    case 'slvfwupgrade':
      o.slvmac = params.slvmac;
      o['plc-link'] = params.plcLink;
      o['pib-link'] = params.pibLink;
      break;
    case 'slvsetname':
      o.slvmac = params.slvmac;
      o.name = params.name;
      break;
    // mstrpair, mstrreset, mstrfactory, mstrlocate: just cmd + authToken
  }
  return JSON.stringify(o);
}

/** PLC link-quality rating, from Packet.getLinkQualityStatus(tx, rx). */
export function linkQualityStatus(tx: number, rx: number): 'Excellent' | 'Good' | 'Poor' | '' {
  if (tx >= 400 && rx >= 400) return 'Excellent';
  if (tx < 100 || rx < 100) return tx === 0 && rx === 0 ? '' : 'Poor';
  return 'Good';
}

export type Quality = 'Excellent' | 'Good' | 'Fair' | 'Poor';

/**
 * Link rating from HomePlug AV2 SNR (dB). SNR tracks real link health far
 * better than the raw PHY rate: healthy links sit ~20-40 dB.
 */
export function snrQuality(snrDb: number): Quality {
  if (snrDb >= 25) return 'Excellent';
  if (snrDb >= 15) return 'Good';
  if (snrDb >= 10) return 'Fair';
  return 'Poor';
}

// ---------------------------------------------------------------------------
// UDP discovery (Ubiquiti TLV beacon)
// ---------------------------------------------------------------------------

export const DISCOVERY_PORT = 10001;
export const DISCOVERY_BROADCAST = '255.255.255.255';
export const DISCOVERY_MULTICAST = '233.89.188.1';
/** v1 probe payload: {type=1, len=0}. */
export const DISCOVERY_PROBE = Buffer.from([1, 0, 0, 0]);

/** Master platform/model strings that identify an EtherMagic switch. */
export const MASTER_MATCH = ['PLCPOE', 'ETHERMAGIC-SWITCH'];

/** TLV type tags inside a discovery beacon (DiscoveryPacket.TYPE_*). */
export const TLV = {
  HWADDR: 1,
  IPINFO: 2,
  UPTIME: 10,
  HOSTNAME: 11,
  PLATFORM: 12,
  ESSID: 13,
  WMODE: 14,
  PLATFORM_FULL: 20,
  MODEL: 21,
  FWVERSION: 22,
  IS_DEFAULT: 23,
  USING_DHCPC: 25,
  DHCPC_BOUND: 26,
  ADDRESS_MODE: 32,
  NETMASK: 33,
  GATEWAY: 34,
  IS_DEFAULT_PASSWORD: 48,
} as const;

export interface DiscoveredDevice {
  ip: string;
  wifimac?: string;
  ethmac?: string;
  hostname?: string;
  platform?: string;
  platformFull?: string;
  model?: string;
  firmware?: string;
  essid?: string;
  uptimeSeconds?: number;
  addressMode?: 'dhcp' | 'static';
  netmask?: string;
  gateway?: string;
  isDefaultPassword?: boolean;
  isMaster: boolean;
  lastSeen: number;
  /** false once beacons go stale; kept in the list rather than removed */
  online?: boolean;
  /** added by IP (never reaped) rather than heard via discovery */
  manual?: boolean;
}

function macStr(b: Buffer): string {
  return Array.from(b)
    .map((x) => x.toString(16).padStart(2, '0').toUpperCase())
    .join(':');
}

function ipStr(b: Buffer): string {
  return Array.from(b)
    .map((x) => x.toString())
    .join('.');
}

/**
 * Parse a Ubiquiti discovery beacon (version byte 1 or 2) into a device.
 * Mirrors DiscoveryPacket.parseV1Packet / processPacket.
 */
export function parseBeacon(buf: Buffer, fromIp: string): DiscoveredDevice | null {
  if (buf.length < 4) return null;
  const version = buf[0];
  if (version !== 1 && version !== 2) return null;

  const total = buf.readUInt16BE(2);
  if (total + 4 > buf.length) return null;

  const d: DiscoveredDevice = { ip: fromIp, isMaster: false, lastSeen: Date.now() };

  const end = total + 4;
  let i = 4;
  while (i < end) {
    // Malformed/truncated TLV: keep what parsed so far rather than throwing.
    if (i + 3 > end) break;
    const type = buf[i];
    const len = buf.readUInt16BE(i + 1);
    if (i + 3 + len > end) break;
    const val = buf.subarray(i + 3, i + 3 + len);
    switch (type) {
      case TLV.HWADDR:
        d.wifimac = macStr(val);
        break;
      case TLV.IPINFO:
        d.ethmac = macStr(val).substring(0, 17);
        break;
      case TLV.UPTIME:
        if (val.length >= 1 && val.length <= 6) d.uptimeSeconds = val.readUIntBE(0, val.length);
        break;
      case TLV.HOSTNAME:
        d.hostname = val.toString('utf8').trim();
        break;
      case TLV.PLATFORM:
        d.platform = val.toString('utf8').trim();
        break;
      case TLV.ESSID:
        d.essid = val.toString('utf8').trim();
        break;
      case TLV.PLATFORM_FULL:
        d.platformFull = val.toString('utf8').trim();
        break;
      case TLV.MODEL:
        d.model = val.toString('utf8').trim();
        break;
      case TLV.FWVERSION:
        d.firmware = val.toString('utf8').trim();
        break;
      case TLV.USING_DHCPC:
        if (len === 1) d.addressMode = val[0] === 1 ? 'dhcp' : 'static';
        break;
      case TLV.ADDRESS_MODE: {
        // Only accept the literal strings; some firmware sends binary here.
        const mode = val.toString('utf8').trim().toLowerCase();
        if (mode === 'dhcp' || mode === 'static') d.addressMode = mode;
        break;
      }
      case TLV.NETMASK:
        d.netmask = ipStr(val);
        break;
      case TLV.GATEWAY:
        d.gateway = ipStr(val);
        break;
      case TLV.IS_DEFAULT_PASSWORD:
        if (len >= 1) d.isDefaultPassword = val[0] !== 0;
        break;
    }
    i += 3 + len;
  }

  d.isMaster =
    MASTER_MATCH.includes((d.platform ?? '').toUpperCase()) ||
    MASTER_MATCH.includes((d.model ?? '').toUpperCase());
  return d;
}
