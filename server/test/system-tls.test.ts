/**
 * The control channel carried through the system's `openssl s_client`, which
 * the desktop app falls back to because Electron's TLS rejects the masters'
 * certificate. Forced here with EM_TLS_CLIENT=system.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hasOpenssl, makeCert, lineServer, tmp } from './tls-helpers.js';

process.env.PINS_FILE = path.join(tmp, 'pins.json');
process.env.EM_TLS_CLIENT = 'system';
const { sendCommand, forgetCertificate } = await import('../src/control.js');

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('system TLS client: sends the command, returns the reply, and enforces the pin', { skip: !hasOpenssl }, async () => {
  const first = await lineServer(makeCert('first'));
  const opts = { port: first.port, retries: 1 };
  const ok = await sendCommand('127.0.0.1', 'mstrinfo', {}, 'tok', opts);
  assert.equal(ok.ok, true, ok.error);
  assert.deepEqual(JSON.parse((ok.json as any).echo), { cmd: 'mstrinfo', authToken: 'tok' });
  await first.close();

  const second = await lineServer(makeCert('second'), first.port);
  const refused = await sendCommand('127.0.0.1', 'mstrinfo', {}, 'tok', opts);
  assert.equal(refused.code, 'ECERTCHANGED');
  assert.deepEqual(second.received, []);

  forgetCertificate('127.0.0.1', opts);
  const again = await sendCommand('127.0.0.1', 'mstrinfo', {}, 'tok', opts);
  assert.equal(again.ok, true, again.error);
  await second.close();
});

test('system TLS client: a reply with no newline followed by a close (as the real masters do) parses cleanly', { skip: !hasOpenssl }, async () => {
  const s = await lineServer(makeCert('closer'), 0, true);
  try {
    const res = await sendCommand('127.0.0.1', 'mstrinfo', {}, 'tok', { port: s.port, retries: 1 });
    assert.equal(res.ok, true, res.error);
    assert.equal((res.json as any)?.status, 'Success', `raw reply: ${res.raw}`);
  } finally {
    await s.close();
  }
});

test('system TLS client: an unreachable port reports a connection error with its errno code', { skip: !hasOpenssl }, async () => {
  const s = await lineServer(makeCert('gone'));
  await s.close();
  const res = await sendCommand('127.0.0.1', 'mstrinfo', {}, 'tok', { port: s.port, retries: 1, timeoutMs: 4000 });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONNREFUSED');
});
