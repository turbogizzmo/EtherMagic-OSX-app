/**
 * Trust-on-first-use pinning of each master's TLS certificate.
 *
 * The masters present a self-signed certificate that cannot be validated the
 * normal way, and the sign-in password is only XOR-obfuscated inside the TLS
 * session. So the first certificate seen for a master is remembered, and any
 * later connection presenting a different one is refused before anything is
 * sent. The user can accept a new certificate explicitly (e.g. after replacing
 * the unit) by forgetting the pin.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const STORE = process.env.PINS_FILE ?? path.join(import.meta.dirname, '..', '.pins.json');
/** target ("host:port") -> the pinned certificate, DER bytes */
const pins = new Map<string, Buffer>();
try {
  const j = JSON.parse(fs.readFileSync(STORE, 'utf8'));
  for (const [k, v] of Object.entries(j)) {
    const der = (v as { der?: unknown })?.der;
    if (typeof der === 'string') pins.set(k, Buffer.from(der, 'base64'));
  }
} catch {
  /* nothing pinned yet */
}

function persist(): void {
  try {
    const out: Record<string, { sha256: string; der: string }> = {};
    for (const [k, der] of pins) out[k] = { sha256: fingerprint(der), der: der.toString('base64') };
    fs.writeFileSync(STORE, JSON.stringify(out, null, 2), { mode: 0o600 });
  } catch {
    /* best effort: the pin still holds for this run */
  }
}

export class CertificateChangedError extends Error {
  code = 'ECERTCHANGED';
  constructor(target: string) {
    super(`the TLS certificate presented by ${target} is not the one seen before; nothing was sent`);
  }
}

export function fingerprint(der: Buffer): string {
  return crypto.createHash('sha256').update(der).digest('hex');
}

/** PEM text for DER certificate bytes. */
export function derToPem(der: Buffer): string {
  const b64 = der.toString('base64').replace(/(.{64})/g, '$1\n').trimEnd();
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

/** DER bytes of the first certificate in PEM text, or null. */
export function pemToDer(text: string): Buffer | null {
  const m = /-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+)-----END CERTIFICATE-----/.exec(text);
  return m ? Buffer.from(m[1].replace(/\s+/g, ''), 'base64') : null;
}

/** The certificate pinned for a target, if any. */
export function pinnedDer(target: string): Buffer | undefined {
  return pins.get(target);
}

/** Pin on first sight; afterwards return an error if the certificate differs. */
export function checkPin(target: string, der: Buffer): CertificateChangedError | null {
  const known = pins.get(target);
  if (!known) {
    pins.set(target, Buffer.from(der));
    persist();
    return null;
  }
  return known.equals(der) ? null : new CertificateChangedError(target);
}

export function forgetPin(target: string): void {
  if (pins.delete(target)) persist();
}
