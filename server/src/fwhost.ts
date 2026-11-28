/**
 * LAN-facing firmware file host, for when the dashboard itself is bound to
 * localhost (the desktop app, or the default standalone setup).
 *
 * A master pulls firmware over plain HTTP from a URL we hand it, so something
 * has to listen on the LAN while flashing. Rather than exposing the whole
 * dashboard, this serves only the exact image files in the catalog (GET/HEAD,
 * nothing else), and is only started the first time an upgrade is requested.
 */
import http from 'node:http';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';

export class FirmwareHost {
  private server?: http.Server;
  private starting?: Promise<number>;

  /** @param files current map of served URL path -> local file path */
  constructor(private files: () => Map<string, string>) {}

  /** Start listening if not already; resolves with the port. */
  ensure(): Promise<number> {
    if (this.starting) return this.starting;
    this.starting = new Promise<number>((resolve, reject) => {
      const server = http.createServer((req, res) => this.handle(req, res));
      server.once('error', (err) => {
        this.starting = undefined;
        reject(err);
      });
      server.listen(Number(process.env.FW_PORT ?? 0), '0.0.0.0', () => {
        this.server = server;
        resolve((server.address() as AddressInfo).port);
      });
    });
    return this.starting;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const deny = (status: number) => {
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end();
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return deny(405);
    let pathname: string;
    try {
      pathname = decodeURIComponent((req.url ?? '').split('?')[0]);
    } catch {
      return deny(400);
    }
    // Exact-match allowlist: only files the catalog lists can be fetched.
    const local = this.files().get(pathname);
    if (!local) return deny(404);
    fs.stat(local, (err, st) => {
      if (err || !st.isFile()) return deny(404);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': st.size });
      if (req.method === 'HEAD') return void res.end();
      fs.createReadStream(local).on('error', () => res.destroy()).pipe(res);
    });
  }

  stop(): void {
    this.server?.close();
    this.server = undefined;
    this.starting = undefined;
  }
}
