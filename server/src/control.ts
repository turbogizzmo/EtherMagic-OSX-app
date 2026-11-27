/**
 * Control-channel client: open a TLS socket to a master, send one JSON
 * command line, read one JSON response line, close. Mirrors TCPClient.useSocket.
 */
import tls from 'node:tls';
import net from 'node:net';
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

/** One connection attempt. */
function sendLineOnce(host: string, line: string, opts: SendOptions = {}): Promise<string> {
  const useTls = opts.tls ?? true;
  const port = opts.port ?? (useTls ? CONTROL_TLS_PORT : CONTROL_PLAIN_PORT);
  const timeoutMs = opts.timeoutMs ?? 8000;

  return new Promise((resolve, reject) => {
    let settled = false;
    let acc = '';

    const onData = (chunk: Buffer) => {
      acc += chunk.toString('utf8');
      const nl = acc.indexOf('\n');
      if (nl >= 0) finish(acc.slice(0, nl).trim());
    };
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };

    // TLS SNI is not allowed for IP literals; only set servername for hostnames.
    const isIp = net.isIP(host) !== 0;
    const socket: net.Socket = useTls
      ? tls.connect({ host, port, rejectUnauthorized: false, ...(isIp ? {} : { servername: host }) })
      : net.connect({ host, port });

    const timer = setTimeout(() => fail(new Error(`timeout after ${timeoutMs}ms talking to ${host}:${port}`)), timeoutMs);

    const onConnect = () => {
      socket.write(line + '\n');
    };
    socket.on(useTls ? 'secureConnect' : 'connect', onConnect);
    socket.on('data', onData);
    socket.on('error', fail);
    socket.on('close', () => {
      // Some firmware closes without a trailing newline; accept what we have.
      if (!settled && acc.length) finish(acc.trim());
      else fail(new Error('connection closed with no response'));
    });
  });
}

export interface CommandResult<T = any> {
  ok: boolean;
  raw: string;
  json?: T;
  error?: string;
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
    return { ok: false, raw: '', error: (e as Error).message };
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
}

export async function authenticate(host: string, password: string, opts: SendOptions = {}): Promise<AuthResult> {
  const res = await sendCommand<Record<string, any>>(host, 'mstrauth', { password }, undefined, opts);
  if (process.env.DEBUG_AUTH) {
    // eslint-disable-next-line no-console
    console.log(`[DEBUG_AUTH] ${host} ok=${res.ok} raw=${JSON.stringify(res.raw)} err=${res.error ?? ''}`);
  }
  if (!res.ok) return { token: null, unreachable: res.error || 'no response' };
  if (!res.json) return { token: null };
  const j = res.json;
  return { token: j.authToken ?? j.token ?? j.auth_token ?? j.auth ?? j.authtoken ?? j.sessionid ?? j.session ?? null };
}
