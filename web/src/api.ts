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
  online?: boolean;
  id?: number;
}

export interface MasterInfo {
  name?: string;
  model?: string;
  firmware?: string;
  bleFirmware?: string;
  mac?: string;
  uptimeSeconds?: number;
  endpoints: Endpoint[];
}

export interface FwImage {
  product: string;
  version: string;
  exists: boolean;
  md5: string;
  sizeBytes: number;
  url: string;
}

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json as T;
}

export const api = {
  health: () => req<{ ok: boolean; firmwareDir: string; lan: string }>('GET', '/api/health'),
  devices: () => req<Device[]>('GET', '/api/devices'),
  probe: () => req('POST', '/api/discover/probe'),
  addManual: (ip: string) => req('POST', '/api/discover/manual', { ip }),
  auth: (ip: string, password: string) => req('POST', `/api/masters/${ip}/auth`, { password }),
  setup: (ip: string, password: string) => req('POST', `/api/masters/${ip}/setup`, { password }),
  logout: (ip: string) => req('POST', `/api/masters/${ip}/logout`),
  info: (ip: string) => req<{ info: MasterInfo; raw: unknown }>('GET', `/api/masters/${ip}/info`),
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
