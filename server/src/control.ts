/**
 * Control-channel client: open a TLS socket to a master, send one JSON
 * command line, read one JSON response line, close. Mirrors TCPClient.useSocket.
 */
import tls from 'node:tls';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { checkPin, forgetPin, pemToDer, pinnedDer, derToPem, fingerprint, CertificateChangedError } from './pins.js';
import { buildCommand, CONTROL_TLS_PORT, CONTROL_PLAIN_PORT, type Cmd, type CmdParams } from './protocol.js';

export interface SendOptions {
  port?: number;
  tls?: boolean;
  timeoutMs?: number;
  /** total connection attempts through transient failures (default 3) */
  retries?: number;
}

/** Connection errors worth retrying: the unit can briefly drop off the LAN. */
const TRANSIENT = new Set(['EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE']);
function isTransient(err: any): boolean {
  const code = err?.code;
  const msg = String(err?.message ?? '');
  return (code && TRANSIENT.has(code)) || msg.includes('timeout') || msg.includes('closed with no response');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Send a raw line and resolve with the first response line, retrying a few
 * times through transient connection failures (the masters flap on and off
 * the LAN, so a single EHOSTUNREACH should not surface as an error).
 */
export async function sendLine(host: string, line: string, opts: SendOptions = {}): Promise<string> {
  const attempts = opts.retries ?? 3;
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await sendLineOnce(host, line, opts);
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1 && isTransient(e)) {
        await sleep(300 * (i + 1));
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

/**
 * Electron's Node is built on BoringSSL, which refuses the masters' certificate
 * outright (KEY_USAGE_BIT_INCORRECT: it is a CA-style cert with only
 * certSign/cRLSign, used as a TLS server cert) and offers no switch to relax
 * that, even with rejectUnauthorized:false. Stock Node (OpenSSL) accepts it.
 * Once we see that error we carry the TLS session through the system's
 * LibreSSL client instead, which macOS ships at this path.
 * EM_TLS_CLIENT=system forces that path from the start (used by the tests).
 */
const SYSTEM_OPENSSL = '/usr/bin/openssl';
let tlsViaSystemOpenssl = process.env.EM_TLS_CLIENT === 'system';

const ERRNO_NAMES = new Map(Object.entries(os.constants.errno).map(([name, n]) => [n, name]));

/** Key a master's certificate pin is stored under. */
const pinTarget = (host: string, port: number) => `${host}:${port}`;

/** Forget the pinned certificate for a master, so the next connection pins afresh. */
export function forgetCertificate(host: string, opts: SendOptions = {}): void {
  forgetPin(pinTarget(host, opts.port ?? CONTROL_TLS_PORT));
}

/** Minimal byte pipe to host:port: write once, receive data, then close/error. */
interface Pipe {
  /** Queued until the connection is up and (for TLS) the certificate matches its pin. */
  write(data: string): void;
  destroy(): void;
}
interface PipeHandlers {
  onData(chunk: Buffer): void;
  onError(err: Error): void;
  onClose(): void;
}

function openSocket(host: string, port: number, useTls: boolean, h: PipeHandlers): Pipe {
  // TLS SNI is not allowed for IP literals; only set servername for hostnames.
  const isIp = net.isIP(host) !== 0;
  const socket: net.Socket = useTls
    ? tls.connect({ host, port, rejectUnauthorized: false, ...(isIp ? {} : { servername: host }) })
    : net.connect({ host, port });
  let pending: string | null = null;
  let connected = false;
  socket.on(useTls ? 'secureConnect' : 'connect', () => {
    if (useTls) {
      const der = (socket as tls.TLSSocket).getPeerCertificate()?.raw;
      const changed = der ? checkPin(pinTarget(host, port), der) : new Error(`${host}:${port} presented no certificate`);
      if (changed) return h.onError(changed);
    }
    connected = true;
    if (pending !== null) socket.write(pending);
  });
  socket.on('data', h.onData);
  socket.on('error', h.onError);
  socket.on('close', h.onClose);
  return {
    write: (data) => (connected ? void socket.write(data) : void (pending = data)),
    destroy: () => socket.destroy(),
  };
}

/** A PEM file holding a pinned certificate, for s_client's -CAfile. */
function pinFile(der: Buffer): string {
  const file = path.join(os.tmpdir(), `em-pin-${fingerprint(der).slice(0, 24)}.pem`);
  const pem = derToPem(der);
  let current = '';
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {
    /* not written yet */
  }
  if (current !== pem) fs.writeFileSync(file, pem, { mode: 0o600 });
  return file;
}

/**
 * TLS through `openssl s_client -quiet`, which relays application data on
 * stdin/stdout with nothing added. The pin is enforced inside the session: the
 * pinned certificate is given as the only trust anchor with verification on,
 * so the handshake itself fails if the master presents anything else.
 * On first contact there is no pin yet, so one handshake-only run reads the
 * certificate and pins it, and the data session then verifies against that.
 */
function openSystemOpenssl(host: string, port: number, h: PipeHandlers): Pipe {
  const kind = net.isIP(host);
  const target = pinTarget(host, port);
  const connect = ['-connect', kind === 6 ? `[${host}]:${port}` : target, ...(kind === 0 ? ['-servername', host] : [])];
  let current: ChildProcess | undefined;
  let session: ChildProcess | undefined;
  let pending: string | null = null;
  let destroyed = false;

  // e.g. "connect: No route to host\nconnect:errno=65"
  const connectError = (stderr: string, code: number | null): Error => {
    const errno = Number(stderr.match(/errno=(\d+)/)?.[1]);
    const reason = stderr.match(/^connect: ?(.+)$/m)?.[1] ?? stderr.trim().split('\n').pop() ?? `openssl exited ${code}`;
    const err: NodeJS.ErrnoException = new Error(`connect ${ERRNO_NAMES.get(errno) ?? 'failed'} ${host}:${port} (${reason})`);
    if (ERRNO_NAMES.has(errno)) err.code = ERRNO_NAMES.get(errno);
    return err;
  };
  const collect = (stream: NodeJS.ReadableStream, limit: number) => {
    const box = { text: '' };
    stream.on('data', (c: Buffer) => {
      if (box.text.length < limit) box.text += c.toString('latin1');
    });
    return box;
  };

  const startSession = (der: Buffer) => {
    if (destroyed) return;
    const child = spawn(
      SYSTEM_OPENSSL,
      ['s_client', '-quiet', '-verify', '1', '-verify_return_error', '-CAfile', pinFile(der), ...connect],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    current = session = child;
    let gotData = false;
    child.stdout.on('data', (c: Buffer) => {
      gotData = true;
      h.onData(c);
    });
    const stderr = collect(child.stderr, 4096);
    child.stdin.on('error', () => { /* EPIPE when the connection failed; reported on close */ });
    child.on('error', h.onError);
    child.on('close', (code) => {
      if (destroyed) return;
      if (!gotData && code) {
        const mismatch = /verify error|certificate verify failed/.test(stderr.text);
        return h.onError(mismatch ? new CertificateChangedError(target) : connectError(stderr.text, code));
      }
      h.onClose();
    });
    if (pending !== null) child.stdin.write(pending);
  };

  const known = pinnedDer(target);
  if (known) {
    startSession(known);
  } else {
    // First contact: handshake only (stdin closed, so s_client exits straight after).
    const probe = spawn(SYSTEM_OPENSSL, ['s_client', ...connect], { stdio: ['ignore', 'pipe', 'pipe'] });
    current = probe;
    const out = collect(probe.stdout, 64 * 1024);
    const stderr = collect(probe.stderr, 4096);
    probe.on('error', h.onError);
    probe.on('close', (code) => {
      if (destroyed) return;
      const der = pemToDer(out.text);
      if (!der) return h.onError(connectError(stderr.text, code));
      const changed = checkPin(target, der);
      if (changed) return h.onError(changed);
      startSession(der);
    });
  }

  return {
    write: (data) => {
      pending = data;
      session?.stdin?.write(data);
    },
    destroy: () => {
      destroyed = true;
      current?.kill();
    },
  };
}

/** One connection attempt. */
function sendLineOnce(host: string, line: string, opts: SendOptions = {}): Promise<string> {
  const useTls = opts.tls ?? true;
  const port = opts.port ?? (useTls ? CONTROL_TLS_PORT : CONTROL_PLAIN_PORT);
  const timeoutMs = opts.timeoutMs ?? 8000;
  const viaOpenssl = useTls && tlsViaSystemOpenssl;

  return new Promise((resolve, reject) => {
    let settled = false;
    let acc = '';

    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pipe.destroy();
      resolve(value);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pipe.destroy();
      if (useTls && !viaOpenssl && String(err?.message).includes('KEY_USAGE_BIT_INCORRECT') && fs.existsSync(SYSTEM_OPENSSL)) {
        tlsViaSystemOpenssl = true;
        resolve(sendLineOnce(host, line, opts));
        return;
      }
      reject(err);
    };

    const handlers: PipeHandlers = {
      onData: (chunk) => {
        acc += chunk.toString('utf8');
        const nl = acc.indexOf('\n');
        if (nl >= 0) finish(acc.slice(0, nl).trim());
      },
      onError: fail,
      onClose: () => {
        // Some firmware closes without a trailing newline; accept what we have.
        if (!settled && acc.length) finish(acc.trim());
        else fail(new Error('connection closed with no response'));
      },
    };

    const timer = setTimeout(() => fail(new Error(`timeout after ${timeoutMs}ms talking to ${host}:${port}`)), timeoutMs);
    const pipe = viaOpenssl ? openSystemOpenssl(host, port, handlers) : openSocket(host, port, useTls, handlers);
    pipe.write(line + '\n');
  });
}

export interface CommandResult<T = any> {
  ok: boolean;
  raw: string;
  json?: T;
  error?: string;
  /** error code of a failed connection, e.g. ECERTCHANGED */
  code?: string;
}

/** Build + send a structured command, parsing the JSON response if present. */
export async function sendCommand<T = any>(
  host: string,
  cmd: Cmd,
  params: CmdParams = {},
  authToken?: string,
  opts: SendOptions = {},
): Promise<CommandResult<T>> {
  const line = buildCommand(cmd, params, authToken);
  try {
    const raw = await sendLine(host, line, opts);
    let json: T | undefined;
    try {
      json = JSON.parse(raw);
    } catch {
      /* non-JSON response */
    }
    return { ok: true, raw, json };
  } catch (e) {
    return { ok: false, raw: '', error: (e as Error).message, code: (e as NodeJS.ErrnoException).code };
  }
}

/**
 * Why a command should be treated as failed, or null if the device confirmed it.
 * The legacy app accepts a reply only when its `status` is "Success"
 * (case-insensitive); the bundled simulator answers "ok".
 */
export function commandFailure(res: CommandResult): string | null {
  if (!res.ok) return res.error || 'no response from device';
  const j = res.json as Record<string, unknown> | undefined;
  const shown = res.raw.length > 200 ? res.raw.slice(0, 200) + '…' : res.raw;
  if (!j || typeof j !== 'object') return `unexpected response from device: ${shown || '(empty)'}`;
  const status = String(j.status ?? '').trim();
  const s = status.toLowerCase();
  if (s === 'success' || s === 'ok') return null;
  if (!status) return `device gave no status, so the command may not have applied: ${shown}`;
  const detail = j.error ?? j.message ?? j.msg ?? j.reason;
  return `device returned "${status}"${detail ? `: ${String(detail)}` : ''}`;
}

/** True when the device answered, but with a non-success status. */
export function deviceRejected(res: CommandResult): boolean {
  const j = res.json as Record<string, unknown> | undefined;
  return res.ok && !!j && typeof j === 'object' && !!String(j.status ?? '').trim() && commandFailure(res) !== null;
}

/**
 * Authenticate to a master. The daemon returns a token; firmware builds have
 * used slightly different field names, so accept the common variants.
 */
export interface AuthResult {
  token: string | null;
  /** set when the master could not be reached at all (as opposed to refusing the password) */
  unreachable?: string;
  /** set when the master presented a different TLS certificate than the pinned one */
  certChanged?: boolean;
}

export async function authenticate(host: string, password: string, opts: SendOptions = {}): Promise<AuthResult> {
  const res = await sendCommand<Record<string, any>>(host, 'mstrauth', { password }, undefined, opts);
  if (process.env.DEBUG_AUTH) {
    // eslint-disable-next-line no-console
    console.log(`[DEBUG_AUTH] ${host} ok=${res.ok} raw=${JSON.stringify(res.raw)} err=${res.error ?? ''}`);
  }
  if (!res.ok) return { token: null, unreachable: res.error || 'no response', certChanged: res.code === 'ECERTCHANGED' || undefined };
  if (!res.json) return { token: null };
  const j = res.json;
  return { token: j.authToken ?? j.token ?? j.auth_token ?? j.auth ?? j.authtoken ?? j.sessionid ?? j.session ?? null };
}
