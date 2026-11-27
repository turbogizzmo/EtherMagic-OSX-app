/**
 * UDP discovery service. Broadcasts the Ubiquiti v1 probe to port 10001 and
 * keeps a live table of beacons heard back. Mirrors DiscoveryPacket.
 */
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import {
  DISCOVERY_PORT,
  DISCOVERY_BROADCAST,
  DISCOVERY_MULTICAST,
  DISCOVERY_PROBE,
  parseBeacon,
  type DiscoveredDevice,
} from './protocol.js';

/** A device is dropped from the table if unheard for this long. */
const STALE_MS = 30_000;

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
      const dev = parseBeacon(msg, rinfo.address);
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
      this.probe();
      this.probeTimer = setInterval(() => this.probe(), probeIntervalMs);
    });

    this.reapTimer = setInterval(() => this.reap(), 5000);
  }

  probe(): void {
    if (!this.socket) return;
    const send = (addr: string) => {
      this.socket!.send(DISCOVERY_PROBE, 0, DISCOVERY_PROBE.length, DISCOVERY_PORT, addr, () => {});
    };
    send(DISCOVERY_BROADCAST);
    send(DISCOVERY_MULTICAST);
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
