// The UUID rewrite must find LC_UUID in thin and universal Mach-O files and
// change nothing else.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { patchFile, uuidFor } = require('../after-pack.cjs');

const OLD = Buffer.from('4c4c44c155553144a1adcd6e51ca04e1', 'hex');

/** Minimal 64-bit Mach-O: header, one filler load command, then LC_UUID. */
function thin() {
  const b = Buffer.alloc(32 + 16 + 24 + 8, 0xee);
  b.writeUInt32LE(0xfeedfacf, 0);
  b.writeUInt32LE(2, 16); // ncmds
  b.writeUInt32LE(0x19, 32); // some other command
  b.writeUInt32LE(16, 36);
  b.writeUInt32LE(0x1b, 48); // LC_UUID
  b.writeUInt32LE(24, 52);
  OLD.copy(b, 56);
  return b;
}

function fat() {
  const slice = thin();
  const offsets = [64, 64 + slice.length + 8];
  const b = Buffer.alloc(offsets[1] + slice.length, 0);
  b.writeUInt32BE(0xcafebabe, 0);
  b.writeUInt32BE(2, 4);
  offsets.forEach((off, i) => {
    b.writeUInt32BE(off, 8 + i * 20 + 8);
    b.writeUInt32BE(slice.length, 8 + i * 20 + 12);
    slice.copy(b, off);
  });
  return { b, offsets };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'em-uuid-'));
const uuid = uuidFor('net.example.app', 'App');

test('uuid is stable per bundle id + executable, and differs between them', () => {
  assert.deepEqual(uuidFor('net.example.app', 'App'), uuid);
  assert.notDeepEqual(uuidFor('net.example.app', 'App Helper'), uuid);
  assert.notDeepEqual(uuidFor('net.example.other', 'App'), uuid);
  assert.equal(uuid.length, 16);
});

test('thin Mach-O: only the 16 UUID bytes change', () => {
  const file = path.join(tmp, 'thin');
  const before = thin();
  fs.writeFileSync(file, before);
  assert.deepEqual(patchFile(file, uuid), ['4C4C44C1-5555-3144-A1AD-CD6E51CA04E1']);
  const after = fs.readFileSync(file);
  assert.deepEqual(after.subarray(56, 72), uuid);
  before.fill(0, 56, 72);
  after.fill(0, 56, 72);
  assert.deepEqual(after, before);
});

test('universal Mach-O: every slice is patched', () => {
  const file = path.join(tmp, 'fat');
  const { b, offsets } = fat();
  fs.writeFileSync(file, b);
  assert.equal(patchFile(file, uuid).length, 2);
  const after = fs.readFileSync(file);
  for (const off of offsets) assert.deepEqual(after.subarray(off + 56, off + 72), uuid);
});

test('a file without LC_UUID is an error, not a silent no-op', () => {
  const file = path.join(tmp, 'nouuid');
  const b = thin();
  b.writeUInt32LE(0x19, 48);
  fs.writeFileSync(file, b);
  assert.throws(() => patchFile(file, uuid), /no LC_UUID/);
});
