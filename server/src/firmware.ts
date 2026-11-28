/**
 * Firmware catalog built from the local firmware-archive (manifest.json).
 *
 * The master pulls firmware itself over HTTP from an `img-link` URL we hand it,
 * then verifies the vendor RSA signature (1.18+) before flashing. We therefore
 * only need to (a) know each image's md5 and local path and (b) serve the bytes.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export interface FwImage {
  product: string;
  version: string;
  versionTuple: [number, number, number];
  file: string; // served path segment, e.g. ethermagic-switch-kernel/3edf-...bin
  localPath: string;
  md5: string;
  sha256: string;
  sizeBytes: number;
  exists: boolean;
  /** url path this server exposes the file at */
  urlPath: string;
}

export interface Catalog {
  dir: string;
  images: FwImage[];
  /** latest image per product */
  latest: Record<string, FwImage | undefined>;
}

interface ManifestEntry {
  product: string;
  version: string;
  version_major: number;
  version_minor: number;
  version_patch: number;
  md5: string;
  sha256_checksum: string;
  file_size: number;
  _links: { data: { href: string } };
}

function resolveDir(explicit?: string): string {
  if (explicit) return explicit;
  // project is .../EtherMagic/ethermagic-dashboard ; archive is a sibling
  const guesses = [
    path.resolve(process.cwd(), '../firmware-archive'),
    path.resolve(process.cwd(), '../../firmware-archive'),
    path.resolve(import.meta.dirname, '../../../firmware-archive'),
  ];
  return guesses.find((g) => fs.existsSync(path.join(g, 'manifest.json'))) ?? guesses[0];
}

export function loadCatalog(explicitDir?: string): Catalog {
  const dir = resolveDir(explicitDir || process.env.FIRMWARE_DIR);
  const images: FwImage[] = [];

  const manifestPath = path.join(dir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const entries: ManifestEntry[] = manifest?._embedded?.firmware ?? [];
    for (const e of entries) {
      const file = `${e.product}/${path.basename(e._links.data.href)}`;
      const localPath = path.join(dir, file);
      images.push({
        product: e.product,
        version: e.version.replace(/^v/, ''),
        versionTuple: [e.version_major, e.version_minor, e.version_patch],
        file,
        localPath,
        md5: e.md5,
        sha256: e.sha256_checksum,
        sizeBytes: e.file_size,
        exists: fs.existsSync(localPath),
        urlPath: `/fw/${file}`,
      });
    }
  }

  const latest: Record<string, FwImage | undefined> = {};
  for (const img of images) {
    const cur = latest[img.product];
    if (!cur || cmpVer(img.versionTuple, cur.versionTuple) > 0) latest[img.product] = img;
  }

  return { dir, images, latest };
}

function cmpVer(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** Best guess at this host's LAN IPv4, so masters can reach our /fw server. */
export function lanAddress(): string {
  if (process.env.HOST_LAN_IP) return process.env.HOST_LAN_IP;
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const ni of ifaces[name] ?? []) {
      if (ni.family === 'IPv4' && !ni.internal) return ni.address;
    }
  }
  return '127.0.0.1';
}

const ipInt = (ip: string) => ip.split('.').reduce((a, b) => (a << 8) + Number(b), 0) >>> 0;

/**
 * This host's address as a given device can reach it: the interface on the
 * device's own subnet. A Mac often has several (VPN, a second adapter), and the
 * first one listed is not necessarily the one the master can route to.
 */
export function lanAddressFor(deviceIp: string): string {
  if (process.env.HOST_LAN_IP) return process.env.HOST_LAN_IP;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      const mask = ipInt(ni.netmask);
      if ((ipInt(ni.address) & mask) === (ipInt(deviceIp) & mask)) return ni.address;
    }
  }
  return lanAddress();
}
