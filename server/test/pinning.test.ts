/**
 * Certificate pinning on the control channel (Node's own TLS), and the
 * files-only firmware host.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hasOpenssl, makeCert, lineServer, tmp } from './tls-helpers.js';

process.env.PINS_FILE = path.join(tmp, 'pins.json');
const { sendCommand, authenticate, forgetCertificate } = await import('../src/control.js');
const { FirmwareHost } = await import('../src/fwhost.js');

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('a master is pinned on first contact and a different certificate is refused before anything is sent', { skip: !hasOpenssl }, async () => {
  const first = await lineServer(makeCert('first'));
  const opts = { port: first.port, retries: 1 };
  const ok = await sendCommand('127.0.0.1', 'mstrinfo', {}, 'tok', opts);
  assert.equal(ok.ok, true);
  assert.equal((ok.json as any).status, 'Success');
  await first.close();

  // Same address, different certificate: an impostor.
  const second = await lineServer(makeCert('second'), first.port);
  const refused = await sendCommand('127.0.0.1', 'mstrinfo', {}, 'tok', opts);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'ECERTCHANGED');
  const auth = await authenticate('127.0.0.1', 'secret', opts);
  assert.equal(auth.certChanged, true);
  assert.deepEqual(second.received, [], 'no command or password may reach a server with the wrong certificate');

  // The user accepts the new certificate.
  forgetCertificate('127.0.0.1', opts);
  const again = await sendCommand('127.0.0.1', 'mstrinfo', {}, 'tok', opts);
  assert.equal(again.ok, true);
  assert.equal(second.received.length, 1);
  await second.close();
});

test('firmware host serves exactly the catalog files and nothing else', async () => {
  const file = path.join(tmp, 'image.bin');
  fs.writeFileSync(file, 'firmware-bytes');
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'not for masters');
  const host = new FirmwareHost(() => new Map([['/fw/product/image.bin', file]]));
  const port = await host.ensure();
  assert.equal(await host.ensure(), port, 'second call reuses the listener');
  const base = `http://127.0.0.1:${port}`;
  try {
    const good = await fetch(`${base}/fw/product/image.bin`);
    assert.equal(good.status, 200);
    assert.equal(await good.text(), 'firmware-bytes');
    assert.equal((await fetch(`${base}/fw/product/../secret.txt`)).status, 404);
    assert.equal((await fetch(`${base}/fw/product/%2e%2e/secret.txt`)).status, 404);
    assert.equal((await fetch(`${base}/api/devices`)).status, 404);
    assert.equal((await fetch(`${base}/fw/product/image.bin`, { method: 'POST' })).status, 405);
  } finally {
    host.stop();
  }
});
