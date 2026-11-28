import { useEffect, useRef, useState } from 'react';

export interface Device {
  ip: string;
  wifimac?: string;
  ethmac?: string;
  hostname?: string;
  platform?: string;
  platformFull?: string;
  model?: string;
  firmware?: string;
  addressMode?: string;
  netmask?: string;
  gateway?: string;
  isDefaultPassword?: boolean;
  isMaster: boolean;
  authed: boolean;
  lastSeen: number;
  online?: boolean;
  manual?: boolean;
}

export interface Endpoint {
  mac: string;
  name?: string;
  poe?: number;
  poeVolts?: number;
  paired?: boolean;
  firmware?: string;
  pibVersion?: string;
  plcVersion?: string;
  hwVer?: string;
  linkTx?: number;
  linkRx?: number;
  txSnr?: number;
  rxSnr?: number;
  snr?: number;
  linkQuality?: string;
  ethStatus?: string;
  ethSpeed?: string;
  ethDuplex?: string;
  fwUpgrading?: boolean;
  attachedMac?: string;
  totalPackets?: number;
  bleVersion?: string;
  uptimeSeconds?: number;
  online?: boolean;
  id?: number;
}

export interface MasterInfo {
  name?: string;
  model?: string;
  firmware?: string;
  bleFirmware?: string;
  mac?: string;
  bleMac?: string;
  uptimeSeconds?: number;
  /** plc_zone as the master reports it, e.g. "NA" / "EU" */
  region?: string;
  ipMode?: string;
  plcVersion?: string;
  hwRev?: string;
  ethStatus?: string;
  ethSpeed?: string;
  ethDuplex?: string;
  hasPassword?: boolean;
  endpoints: Endpoint[];
}

/** [bucket start ms, tx Mbps, rx Mbps, tx SNR dB, rx SNR dB] */
export type HistoryPoint = [number, number | null, number | null, number | null, number | null];

export interface HistoryData {
  enabled: boolean;
  intervalSeconds: number;
  retentionDays: number;
  hours: number;
  from: number;
  to: number;
  bucketMs: number;
  endpoints: { mac: string; name?: string; points: HistoryPoint[] }[];
}

export interface DashEvent {
  t: number;
  kind: string;
  text: string;
  mac?: string;
}

/** Netmask / gateway taken from the dashboard host's own network (the master doesn't report them). */
export interface InferredNetwork {
  netmask: string;
  gateway?: string;
  inferred: true;
}

export interface Condition {
  responseMs: number;
  beaconAgeSeconds: number | null;
  recorded: {
    windowHours: number;
    answeredPct: number | null;
    reboots: number;
    outages: number;
    endpointDrops: number;
    lastRebootSeen?: number;
  } | null;
}

export interface LanDevice {
  ip: string;
  mac: string;
  name?: string;
  self?: boolean;
  gateway?: boolean;
}

export interface LanData {
  subnet: string | null;
  devices: LanDevice[];
}

/** The user's note on what is plugged into an adapter, keyed by endpoint MAC. */
export interface EndpointLabel {
  note?: string;
  deviceMac?: string;
}
export type Labels = Record<string, EndpointLabel>;

export interface PlcCounters {
  pass: number;
  fail: number;
  errPct: number;
  recentErrPct?: number;
}

/** One powerline chip, as reported by the chips themselves (needs the read-only helper). */
export interface PlcStation {
  local: boolean;
  role: string;
  tei: number;
  mac: string;
  bridged?: string;
  bridgedIsOwn?: boolean;
  txMbps?: number;
  rxMbps?: number;
  chipset?: string;
  firmware?: string;
  tx?: PlcCounters;
  rx?: PlcCounters;
}

export type PlcData =
  | { available: false; reason: 'disabled' | 'not-installed' | 'not-permitted' | 'no-answer'; detail?: string }
  | { available: true; iface: string; at: number; stations: PlcStation[] };

export interface FwImage {
  product: string;
  version: string;
  exists: boolean;
  md5: string;
  sizeBytes: number;
  url: string;
}

/** Fired on window when the server asks for the dashboard access key. */
export const KEY_REQUIRED = 'em-dashboard-key-required';

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  // The server wants the dashboard access key (we're not on the host machine).
  if (res.status === 401 && json.code === 'dashboard-key') window.dispatchEvent(new Event(KEY_REQUIRED));
  if (!res.ok) throw Object.assign(new Error(json.error || `HTTP ${res.status}`), { code: json.code as string | undefined });
  return json as T;
}

export const api = {
  health: () => req<{ ok: boolean; firmwareDir: string; lan: string }>('GET', '/api/health'),
  login: (key: string) => req('POST', '/api/login', { key }),
  devices: () => req<Device[]>('GET', '/api/devices'),
  probe: () => req('POST', '/api/discover/probe'),
  addManual: (ip: string) => req('POST', '/api/discover/manual', { ip }),
  /** trustNewCertificate: the user accepted that this master now presents a different TLS certificate */
  auth: (ip: string, password: string, trustNewCertificate = false) =>
    req('POST', `/api/masters/${ip}/auth`, { password, ...(trustNewCertificate ? { trustNewCertificate: true } : {}) }),
  setup: (ip: string, password: string) => req('POST', `/api/masters/${ip}/setup`, { password }),
  logout: (ip: string) => req('POST', `/api/masters/${ip}/logout`),
  info: (ip: string) => req<{ info: MasterInfo; raw: unknown; network?: InferredNetwork | null; condition?: Condition }>('GET', `/api/masters/${ip}/info`),
  lan: (ip: string) => req<LanData>('GET', `/api/masters/${ip}/lan`),
  plc: (ip: string) => req<PlcData>('GET', `/api/masters/${ip}/plc`),
  labels: () => req<Labels>('GET', '/api/labels'),
  setLabel: (mac: string, label: EndpointLabel) => req<{ ok: boolean; labels: Labels }>('PUT', `/api/endpoints/${mac}/label`, label),
  history: (ip: string, hours: number) => req<HistoryData>('GET', `/api/masters/${ip}/history?hours=${hours}`),
  events: (ip: string) => req<{ enabled: boolean; events: DashEvent[] }>('GET', `/api/masters/${ip}/events?limit=100`),
  setName: (ip: string, name: string) => req('POST', `/api/masters/${ip}/name`, { name }),
  setPassword: (ip: string, password: string) => req('POST', `/api/masters/${ip}/password`, { password }),
  locate: (ip: string) => req('POST', `/api/masters/${ip}/locate`),
  reset: (ip: string) => req('POST', `/api/masters/${ip}/reset`),
  factory: (ip: string) => req('POST', `/api/masters/${ip}/factory`, { confirm: 'FACTORY' }),
  pair: (ip: string) => req('POST', `/api/masters/${ip}/pair`),
  leds: (ip: string, on: boolean) => req('POST', `/api/masters/${ip}/leds`, { on }),
  fwUpgrade: (ip: string) => req('POST', `/api/masters/${ip}/fwupgrade`, { confirm: 'UPGRADE' }),
  btUpgrade: (ip: string) => req('POST', `/api/masters/${ip}/btupgrade`, { confirm: 'UPGRADE' }),
  // endpoints
  epName: (ip: string, mac: string, name: string) =>
    req('POST', `/api/masters/${ip}/endpoints/${mac}/name`, { name }),
  epPoe: (ip: string, mac: string, poe: number) =>
    req('POST', `/api/masters/${ip}/endpoints/${mac}/poe`, { poe }),
  epLocate: (ip: string, mac: string) => req('POST', `/api/masters/${ip}/endpoints/${mac}/locate`),
  epReset: (ip: string, mac: string) => req('POST', `/api/masters/${ip}/endpoints/${mac}/reset`),
  epFactory: (ip: string, mac: string) =>
    req('POST', `/api/masters/${ip}/endpoints/${mac}/factory`, { confirm: 'FACTORY' }),
  epUpgrade: (ip: string, mac: string, region: 'na' | 'eu') =>
    req('POST', `/api/masters/${ip}/endpoints/${mac}/fwupgrade`, { region, confirm: 'UPGRADE' }),
  epUpgradeAll: (ip: string, region: 'na' | 'eu') =>
    req('POST', `/api/masters/${ip}/endpoints/upgradeall`, { region, confirm: 'UPGRADE' }),
  firmware: () =>
    req<{ dir: string; lan: string; base: string; images: FwImage[] }>('GET', '/api/firmware'),
};

/** Live device list over WebSocket, falling back to polling. */
export function useDevices(): Device[] {
  const [devices, setDevices] = useState<Device[]>([]);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    let closed = false;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const connect = () => {
      const ws = new WebSocket(`${proto}://${location.host}/ws`);
      wsRef.current = ws;
      ws.onmessage = (e) => {
        try {
          const msg = JSON.parse(e.data);
          if (msg.type === 'devices') setDevices(msg.payload);
        } catch {}
      };
      ws.onclose = () => {
        if (!closed) setTimeout(connect, 2000);
      };
    };
    connect();
    api.devices().then(setDevices).catch(() => {});
    return () => {
      closed = true;
      wsRef.current?.close();
    };
  }, []);

  return devices;
}
