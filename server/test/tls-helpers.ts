/** Shared by the transport tests: a one-line JSON TLS server and throwaway certificates. */
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';

export const OPENSSL = '/usr/bin/openssl';
export const hasOpenssl = fs.existsSync(OPENSSL);
export const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'em-tls-'));

export function makeCert(name: string): { cert: Buffer; key: Buffer } {
  const key = path.join(tmp, `${name}-key.pem`);
  const cert = path.join(tmp, `${name}-cert.pem`);
  execFileSync(OPENSSL, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${name}`, '-keyout', key, '-out', cert], { stdio: 'ignore' });
  return { cert: fs.readFileSync(cert), key: fs.readFileSync(key) };
}

/**
 * Answers each received line with {"status":"Success","echo":<line>}. Records what it received.
 * closeAfterReply mimics the real masters: no trailing newline, then the connection is closed.
 */
export function lineServer(creds: { cert: Buffer; key: Buffer }, port = 0, closeAfterReply = false) {
  const received: string[] = [];
  const server = tls.createServer(creds, (socket) => {
    let buf = '';
    socket.on('data', (c) => {
      buf += c.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      received.push(buf.slice(0, nl));
      const reply = JSON.stringify({ status: 'Success', echo: buf.slice(0, nl) });
      if (closeAfterReply) socket.end(reply);
      else socket.write(reply + '\n');
    });
    socket.on('error', () => {});
  });
  return new Promise<{ port: number; received: string[]; close: () => Promise<void> }>((resolve) => {
    server.listen(port, '127.0.0.1', () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        received,
        close: () => new Promise((r) => server.close(() => r())),
      }),
    );
  });
}
