/**
 * Protection for the dashboard's own HTTP API and WebSocket.
 *
 * The dashboard holds device session tokens and can reboot, factory-reset and
 * flash hardware, so its API must not be drivable by (a) a web page the user
 * happens to visit, or (b) anyone else on the LAN when bound to 0.0.0.0.
 *
 *   1. Host allowlist   — blocks DNS rebinding (a hostile domain re-pointed at
 *                         this server arrives with that domain in `Host`).
 *   2. Origin allowlist — blocks cross-site requests and cross-site WebSockets.
 *   3. Access key       — required from any non-loopback client. Only relevant
 *                         when bound beyond localhost; local use needs no key.
 *
 * `/fw/` is exempt from all three: masters pull firmware from it with a plain
 * embedded HTTP client, and the images are public vendor releases.
 */
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// DASHBOARD_KEY_FILE lets a packaged build keep the key in its data folder: the
// default sits beside the code, which inside a signed .app would break its seal.
const KEY_FILE = process.env.DASHBOARD_KEY_FILE ?? path.join(import.meta.dirname, '..', '.dashboard-key');
const COOKIE = 'em_dash';

export interface RequestLike {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  remoteAddress?: string;
}

export interface Denial {
  status: number;
  body: { error: string; code?: string };
}

export function isLoopback(addr?: string): boolean {
  if (!addr) return false;
  const a = addr.replace(/^::ffff:/i, '');
  return a === '::1' || a.startsWith('127.');
}

/** Hostname part of a Host header ("name:port", "[v6]:port"), lower-cased. */
export function hostnameOf(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 0 ? h.slice(1, end) : null;
  }
  const colon = h.lastIndexOf(':');
  // more than one colon and no brackets = bare IPv6 literal
  if (colon >= 0 && h.indexOf(':') === colon) return h.slice(0, colon) || null;
  return h || null;
}

let cache: { at: number; set: Set<string> } | null = null;

/** Names this server legitimately answers to: loopback, own IPs, own hostname, ALLOWED_HOSTS. */
export function allowedHostnames(): Set<string> {
  if (cache && Date.now() - cache.at < 10_000) return cache.set;
  const set = new Set<string>(['localhost', '127.0.0.1', '::1']);
  const add = (v?: string) => {
    const s = v?.trim().toLowerCase();
    if (s && s !== '0.0.0.0' && s !== '::') set.add(s);
  };
  add(process.env.HOST);
  add(process.env.HOST_LAN_IP);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) add(ni.address.split('%')[0]);
  }
  const hn = os.hostname().toLowerCase();
  add(hn);
  add(hn.split('.')[0]);
  add(`${hn.split('.')[0]}.local`);
  for (const h of (process.env.ALLOWED_HOSTS ?? '').split(',')) add(h);
  cache = { at: Date.now(), set };
  return set;
}

function originAllowed(origin: string): boolean {
  try {
    const hn = new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return allowedHostnames().has(hn);
  } catch {
    return false; // includes the opaque "null" origin
  }
}

// --- access key --------------------------------------------------------------

let key: string | null = null;

/** The dashboard access key: DASHBOARD_TOKEN, else a generated one kept in DASHBOARD_KEY_FILE (default server/.dashboard-key). */
export function accessKey(): string {
  if (key) return key;
  if (process.env.DASHBOARD_TOKEN) return (key = process.env.DASHBOARD_TOKEN);
  try {
    const stored = fs.readFileSync(KEY_FILE, 'utf8').trim();
    if (stored) return (key = stored);
  } catch {
    /* not generated yet */
  }
  key = crypto.randomBytes(18).toString('base64url');
  try {
    fs.writeFileSync(KEY_FILE, key + '\n', { mode: 0o600 });
    fs.chmodSync(KEY_FILE, 0o600);
  } catch {
    /* best effort: the key still works for this run */
  }
  return key;
}

const digest = (s: string) => crypto.createHash('sha256').update(s).digest();
const safeEqual = (a: string, b: string) => crypto.timingSafeEqual(digest(a), digest(b));

/** Cookie value proving the browser presented the key (never the key itself). */
function cookieValue(): string {
  return crypto.createHash('sha256').update(`${COOKIE}:${accessKey()}`).digest('hex');
}

export function keyMatches(input: unknown): boolean {
  return typeof input === 'string' && input.length > 0 && safeEqual(input.trim(), accessKey());
}

export function sessionCookie(): string {
  return `${COOKIE}=${cookieValue()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`;
}

function hasValidCookie(header: string | string[] | undefined): boolean {
  const raw = Array.isArray(header) ? header.join(';') : header;
  if (!raw) return false;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === COOKIE && safeEqual(part.slice(eq + 1).trim(), cookieValue())) return true;
  }
  return false;
}

// --- the check ---------------------------------------------------------------

/** Decide whether a request (HTTP or WebSocket upgrade) may proceed. null = allowed. */
export function evaluate(req: RequestLike): Denial | null {
  const pathOnly = req.url.split('?')[0];
  if (pathOnly.startsWith('/fw/')) return null;

  const host = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
  const hn = hostnameOf(host);
  if (!hn || !allowedHostnames().has(hn)) {
    return {
      status: 403,
      body: { error: `host "${host ?? ''}" is not allowed; add it to ALLOWED_HOSTS if this is how you reach the dashboard` },
    };
  }

  const origin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
  if (origin && !originAllowed(origin)) {
    return { status: 403, body: { error: 'cross-site request blocked' } };
  }

  const isApi = pathOnly.startsWith('/api/') || pathOnly === '/ws';
  if (!isApi || pathOnly === '/api/login') return null;

  if (!isLoopback(req.remoteAddress) && !hasValidCookie(req.headers.cookie)) {
    return { status: 401, body: { error: 'dashboard access key required', code: 'dashboard-key' } };
  }
  return null;
}
