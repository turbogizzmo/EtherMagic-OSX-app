// electron-builder afterPack hook: give this app's executables their own Mach-O UUID.
//
// Why: electron-builder copies the prebuilt Electron binaries unchanged, so every
// app on the same Electron version has the same LC_UUID in its main executable
// (and helpers). macOS Local Network privacy tracks programs by that UUID as well
// as by bundle id, so EtherMagic collided with stock Electron (com.github.Electron)
// and with its own earlier bundle ids, and the permission prompt never appeared.
//
// The new UUID is derived from the bundle id + executable name, so it is unique
// to this app and stable across rebuilds. Patching the bytes invalidates the
// existing signature, so each patched bundle is ad-hoc re-signed here; the hook
// then runs sign.mjs to sign the whole app with the self-signed identity, so
// the .dmg electron-builder makes next contains the signed app.
//
// Also usable by hand:  node after-pack.cjs <path/to/App.app> <bundle.id>
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const MH_MAGIC_64 = 0xfeedfacf; // little-endian 64-bit Mach-O
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const LC_UUID = 0x1b;

function uuidFor(bundleId, exeName) {
  const b = createHash('sha256').update(`${bundleId}\0${exeName}`).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50; // version 5-style (name-based)
  b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
  return Buffer.from(b);
}

function fmt(b) {
  const h = b.toString('hex').toUpperCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Offsets of every thin Mach-O slice in the file (one for thin, N for universal).
function sliceOffsets(buf) {
  const be = buf.readUInt32BE(0);
  if (be === FAT_MAGIC || be === FAT_MAGIC_64) {
    const n = buf.readUInt32BE(4);
    const offs = [];
    for (let i = 0; i < n; i++) {
      offs.push(be === FAT_MAGIC
        ? buf.readUInt32BE(8 + i * 20 + 8)
        : Number(buf.readBigUInt64BE(8 + i * 32 + 8)));
    }
    return offs;
  }
  return [0];
}

function patchFile(file, uuid) {
  const buf = fs.readFileSync(file);
  const changes = [];
  for (const base of sliceOffsets(buf)) {
    if (buf.readUInt32LE(base) !== MH_MAGIC_64) throw new Error(`${file}: not a 64-bit Mach-O`);
    const ncmds = buf.readUInt32LE(base + 16);
    let p = base + 32;
    let found = false;
    for (let i = 0; i < ncmds; i++) {
      const cmd = buf.readUInt32LE(p);
      const size = buf.readUInt32LE(p + 4);
      if (cmd === LC_UUID) {
        changes.push(fmt(buf.subarray(p + 8, p + 24)));
        uuid.copy(buf, p + 8);
        found = true;
        break;
      }
      p += size;
    }
    if (!found) throw new Error(`${file}: no LC_UUID load command`);
  }
  fs.writeFileSync(file, buf);
  return changes;
}

// Returns false (instead of failing the build) when codesign refuses, which
// happens when the output dir is inside an iCloud-synced folder that keeps
// re-stamping com.apple.FinderInfo. The bundle then has an invalid signature
// until sign.mjs is run on a clean copy outside that folder.
function adhocSign(target) {
  try {
    execFileSync('xattr', ['-cr', target], { stdio: 'ignore' });
    execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', '--preserve-metadata=entitlements', target], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function setUuids(appPath, bundleId) {
  const exeOf = (bundle) => {
    const plist = path.join(bundle, 'Contents', 'Info.plist');
    const name = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleExecutable', plist], { encoding: 'utf8' }).trim();
    return path.join(bundle, 'Contents', 'MacOS', name);
  };

  // Helpers first (inside-out, so re-signing nests correctly), then the main app.
  const fw = path.join(appPath, 'Contents', 'Frameworks');
  const bundles = fs.existsSync(fw)
    ? fs.readdirSync(fw).filter((n) => n.endsWith('.app')).map((n) => path.join(fw, n))
    : [];
  bundles.push(appPath);

  let unsigned = 0;
  for (const bundle of bundles) {
    const exe = exeOf(bundle);
    const uuid = uuidFor(bundleId, path.basename(exe));
    const old = patchFile(exe, uuid);
    if (!adhocSign(bundle)) unsigned++;
    console.log(`  • uuid ${path.basename(exe)}: ${old.join(',')} -> ${fmt(uuid)}`);
  }
  if (unsigned) {
    console.warn(`  • uuid: could not ad-hoc re-sign ${unsigned} bundle(s) here (xattr detritus). ` +
      'The app will not launch until sign.mjs is run on a clean copy.');
  }
}

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const info = context.packager.appInfo;
  const appPath = path.join(context.appOutDir, `${info.productFilename}.app`);
  setUuids(appPath, info.id);
  execFileSync(process.execPath, [path.join(__dirname, 'sign.mjs'), appPath], { stdio: 'inherit' });
};
exports.patchFile = patchFile;
exports.uuidFor = uuidFor;

if (require.main === module) {
  const [appPath, bundleId] = process.argv.slice(2);
  if (!appPath || !bundleId) {
    console.error('usage: node after-pack.cjs <App.app> <bundle.id>');
    process.exit(1);
  }
  setUuids(appPath, bundleId);
}
