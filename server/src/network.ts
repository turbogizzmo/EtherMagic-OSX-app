/**
 * The masters' beacons and mstrinfo don't carry a netmask or gateway. When a
 * master sits on the same subnet as one of this host's interfaces, its network
 * settings are (for a DHCP unit, almost certainly) the same as ours, so we can
 * report this host's netmask and default gateway — clearly marked as inferred.
 */
import os from 'node:os';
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
