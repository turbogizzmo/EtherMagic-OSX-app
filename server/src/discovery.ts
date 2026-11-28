/**
 * UDP discovery service. Listens on port 10001 for the masters' beacons (they
 * broadcast one every ~10s unprompted) and probes with the Ubiquiti v1 probe by
 * broadcast and multicast. Keeps a live table of what was heard. Mirrors
 * DiscoveryPacket.
 *
 * A unicast sweep of each local subnet is also available for masters that
 * ignore broadcast probes. It costs one packet (and usually one ARP request)
 * per address, so it runs once at startup and when the user asks for a probe,
 * never on the periodic timer.
 */
import dgram from 'node:dgram';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import {
  DISCOVERY_PORT,
  DISCOVERY_BROADCAST,
  DISCOVERY_MULTICAST,
  DISCOVERY_PROBE,
  parseBeacon,
  type DiscoveredDevice,
} from './protocol.js';

/** A device is marked offline (but kept in the table) if unheard for this long. */
const STALE_MS = 30_000;

/** Largest subnet we will unicast-sweep, to avoid flooding big LANs. */
const MAX_SWEEP_HOSTS = 1024;

function ipToInt(ip: string): number | null {
  const p = ip.split('.');
  if (p.length !== 4) return null;
  let n = 0;
  for (const part of p) {
    const b = Number(part);
    if (!Number.isInteger(b) || b < 0 || b > 255) return null;
    n = (n << 8) | b;
  }
  return n >>> 0;
}
function intToIp(n: number): string {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

/**
 * Every unicast IPv4 host address on each local subnet this machine is on
 * (excluding our own address, the network and the broadcast address). Subnets
 * larger than MAX_SWEEP_HOSTS are skipped.
 */
function localUnicastPeers(): string[] {
  const peers: string[] = [];
  const seen = new Set<string>();
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const ipN = ipToInt(a.address);
      const maskN = a.netmask ? ipToInt(a.netmask) : null;
      if (ipN === null || maskN === null || maskN === 0) continue;
      const network = (ipN & maskN) >>> 0;
      const broadcast = (network | (~maskN >>> 0)) >>> 0;
      const count = broadcast - network - 1;
      if (count <= 0 || count > MAX_SWEEP_HOSTS) continue;
      for (let h = network + 1; h < broadcast; h++) {
        if (h === ipN) continue;
        const ip = intToIp(h >>> 0);
        if (!seen.has(ip)) { seen.add(ip); peers.push(ip); }
      }
    }
  }
  return peers;
}

export class DiscoveryService extends EventEmitter {
  private socket?: dgram.Socket;
  private probeTimer?: NodeJS.Timeout;
  private reapTimer?: NodeJS.Timeout;
  private devices = new Map<string, DiscoveredDevice>();

  start(probeIntervalMs = 5000): void {
    if (this.socket) return;
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket = socket;

    socket.on('message', (msg, rinfo) => {
      let dev: DiscoveredDevice | null = null;
      try {
        dev = parseBeacon(msg, rinfo.address);
      } catch {
        return; // anything on the LAN can send to this port; ignore junk
      }
      if (!dev || !dev.wifimac) return;
      dev.lastSeen = Date.now();
      dev.online = true;
      const key = dev.wifimac;
      const prev = this.devices.get(key);
      this.devices.set(key, { ...prev, ...dev });
      this.emit('device', this.devices.get(key));
    });

    socket.on('error', (err) => this.emit('error', err));

    socket.bind(DISCOVERY_PORT, () => {
      try {
        socket.setBroadcast(true);
        try {
          socket.addMembership(DISCOVERY_MULTICAST);
        } catch {
          /* multicast join can fail on some hosts; broadcast still works */
        }
      } catch (e) {
        this.emit('error', e);
      }
      this.probe(true);
      this.probeTimer = setInterval(() => this.probe(), probeIntervalMs);
    });

    this.reapTimer = setInterval(() => this.reap(), 5000);
  }

  /** @param sweep also send a directed probe to every address on the local subnets */
  probe(sweep = false): void {
    if (!this.socket) return;
    const send = (addr: string) => {
      this.socket!.send(DISCOVERY_PROBE, 0, DISCOVERY_PROBE.length, DISCOVERY_PORT, addr, () => {});
    };
    send(DISCOVERY_BROADCAST);
    send(DISCOVERY_MULTICAST);
    if (sweep) for (const ip of localUnicastPeers()) send(ip);
  }

  private reap(): void {
    const now = Date.now();
    for (const [, dev] of this.devices) {
      // Keep known masters in the list; just mark them offline when their
      // beacons go stale, so a brief LAN drop doesn't blank the dashboard.
      // Manually added masters are never aged out at all.
      if (!dev.manual && dev.online !== false && now - dev.lastSeen > STALE_MS) {
        dev.online = false;
        this.emit('device', dev);
      }
    }
  }

  list(): DiscoveredDevice[] {
    return [...this.devices.values()].sort((a, b) => {
      if (a.isMaster !== b.isMaster) return a.isMaster ? -1 : 1;
      return (a.hostname ?? a.ip).localeCompare(b.hostname ?? b.ip);
    });
  }

  /** Is this IP a device we discovered or the user added? */
  knows(ip: string): boolean {
    for (const d of this.devices.values()) if (d.ip === ip) return true;
    return false;
  }

  /**
   * Remember a master from a previous run so it is listed (as offline) straight
   * after a restart, instead of vanishing until its next beacon. Its beacon, keyed
   * by the same MAC, then takes over the entry.
   */
  seed(ip: string, mac: string, hostname?: string, firmware?: string): void {
    if (this.devices.has(mac)) return;
    this.devices.set(mac, { ip, wifimac: mac, hostname: hostname ?? ip, firmware, isMaster: true, lastSeen: 0, online: false });
  }

  /** Manually record a master by IP (for units on another subnet). */
  addManual(ip: string): void {
    const key = `manual:${ip}`;
    this.devices.set(key, {
      ip,
      wifimac: key,
      hostname: ip,
      isMaster: true,
      lastSeen: Date.now(),
      online: true,
      manual: true,
    });
    this.emit('device', this.devices.get(key));
  }

  stop(): void {
    clearInterval(this.probeTimer);
    clearInterval(this.reapTimer);
    this.socket?.close();
    this.socket = undefined;
  }
}
