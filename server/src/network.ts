/**
 * The masters' beacons and mstrinfo don't carry a netmask or gateway. When a
 * master sits on the same subnet as one of this host's interfaces, its network
 * settings are (for a DHCP unit, almost certainly) the same as ours, so we can
 * report this host's netmask and default gateway — clearly marked as inferred.
 */
import os from 'node:os';
import dns from 'node:dns/promises';
import { execFile } from 'node:child_process';

const toInt = (ip: string) => ip.split('.').reduce((a, b) => (a << 8) + Number(b), 0) >>> 0;

let gwCache: { at: number; value: string | null } | null = null;

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 2000 }, (err, stdout) => resolve(err ? '' : stdout));
  });
}

/** This host's default IPv4 gateway (macOS / Linux), cached for a minute. */
async function defaultGateway(): Promise<string | null> {
  if (gwCache && Date.now() - gwCache.at < 60_000) return gwCache.value;
  let value: string | null = null;
  if (process.platform === 'darwin') {
    value = /gateway:\s*(\d+\.\d+\.\d+\.\d+)/.exec(await run('/sbin/route', ['-n', 'get', 'default']))?.[1] ?? null;
  } else if (process.platform === 'linux') {
    value = /default via (\d+\.\d+\.\d+\.\d+)/.exec(await run('ip', ['-4', 'route', 'show', 'default']))?.[1] ?? null;
  }
  gwCache = { at: Date.now(), value };
  return value;
}

export interface InferredNetwork {
  netmask: string;
  gateway?: string;
  /** always true: taken from this host's interface, not reported by the device */
  inferred: true;
}

export async function inferNetwork(deviceIp: string): Promise<InferredNetwork | null> {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      const mask = toInt(ni.netmask);
      if ((toInt(ni.address) & mask) !== (toInt(deviceIp) & mask)) continue;
      const gw = await defaultGateway();
      return {
        netmask: ni.netmask,
        // only if the gateway is on that same subnet
        gateway: gw && (toInt(gw) & mask) === (toInt(deviceIp) & mask) ? gw : undefined,
        inferred: true,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Devices on the LAN (from this host's ARP table)
// ---------------------------------------------------------------------------

export interface LanDevice {
  ip: string;
  mac: string;
  /** reverse-DNS name, when the router provides one */
  name?: string;
  self?: boolean;
  gateway?: boolean;
}

const normMac = (m: string) =>
  m.split(':').map((o) => o.padStart(2, '0')).join(':').toUpperCase();

/** Parse `arp -an` (macOS/BSD) or `ip -4 neigh` (Linux) output into ip/mac pairs. */
export function parseArp(text: string): { ip: string; mac: string }[] {
  const out: { ip: string; mac: string }[] = [];
  for (const line of text.split('\n')) {
    const m =
      /\((\d+\.\d+\.\d+\.\d+)\) at ([0-9a-fA-F]{1,2}(?::[0-9a-fA-F]{1,2}){5})\b/.exec(line) ??
      /^(\d+\.\d+\.\d+\.\d+) .*lladdr ([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5})\b/.exec(line);
    if (!m) continue;
    const mac = normMac(m[2]);
    // skip broadcast and multicast entries
    if (mac === 'FF:FF:FF:FF:FF:FF' || (parseInt(mac.slice(0, 2), 16) & 1) === 1) continue;
    out.push({ ip: m[1], mac });
  }
  return out;
}

function ifaceFor(deviceIp: string) {
  let fallback: os.NetworkInterfaceInfo | undefined;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      fallback ??= ni;
      const mask = toInt(ni.netmask);
      if ((toInt(ni.address) & mask) === (toInt(deviceIp) & mask)) return ni;
    }
  }
  return fallback;
}

/** Name of this host's interface on the same subnet as a device (e.g. "en0"). */
export function ifaceNameFor(deviceIp: string): string | undefined {
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      const mask = toInt(ni.netmask);
      if ((toInt(ni.address) & mask) === (toInt(deviceIp) & mask)) return name;
    }
  }
  return undefined;
}

const fromInt = (n: number) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');

/** Devices this host already knows (its ARP table) on the same network as the given master. */
export async function lanDevices(deviceIp: string) {
  const ni = ifaceFor(deviceIp);
  if (!ni) return { subnet: null, devices: [] as LanDevice[] };
  const mask = toInt(ni.netmask);
  const inSubnet = (ip: string) => (toInt(ip) & mask) === (toInt(ni.address) & mask);

  const text =
    process.platform === 'linux' ? await run('ip', ['-4', 'neigh']) : await run('/usr/sbin/arp', ['-an']);
  const gw = await defaultGateway();
  const seen = new Map<string, LanDevice>();
  seen.set(ni.address, { ip: ni.address, mac: normMac(ni.mac), self: true });
  for (const e of parseArp(text)) {
    if (inSubnet(e.ip) && !seen.has(e.ip)) seen.set(e.ip, { ...e, gateway: e.ip === gw || undefined });
  }
  const devices = [...seen.values()].sort((a, b) => toInt(a.ip) - toInt(b.ip));

  // Names are a nicety: ask the resolver, but never wait long for it.
  await Promise.all(
    devices.map(async (d) => {
      try {
        const names = await Promise.race([
          dns.reverse(d.ip),
          new Promise<string[]>((r) => setTimeout(() => r([]), 800)),
        ]);
        if (names[0]) d.name = names[0];
      } catch {
        /* no PTR record */
      }
    }),
  );
  const bits = 32 - Math.round(Math.log2((~mask >>> 0) + 1));
  return { subnet: `${fromInt((toInt(ni.address) & mask) >>> 0)}/${bits}`, devices };
}
