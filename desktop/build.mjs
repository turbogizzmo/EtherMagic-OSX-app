// Builds the payload the Electron app ships: the web bundle, the server bundled
// to a single ESM file, icons, and (with --with-firmware) the firmware archive.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';

const desktop = import.meta.dirname;
const root = path.resolve(desktop, '..'); // ethermagic-dashboard
const repo = path.resolve(root, '..'); // EtherMagic (holds firmware-archive)
const appDir = path.join(desktop, 'app');

const withFirmware = process.argv.includes('--with-firmware');

console.log('• cleaning app/');
fs.rmSync(appDir, { recursive: true, force: true });
fs.mkdirSync(appDir, { recursive: true });

console.log('• building web (vite)');
execSync('npm --workspace web run build', { cwd: root, stdio: 'inherit' });
fs.cpSync(path.join(root, 'web', 'dist'), path.join(appDir, 'web'), { recursive: true });

console.log('• bundling server (esbuild)');
await esbuild.build({
  entryPoints: [path.join(root, 'server', 'src', 'index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: path.join(appDir, 'server.mjs'),
  // Some bundled CJS deps call require() at runtime; give them one.
  banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" },
  logLevel: 'info',
});

if (withFirmware) {
  const src = path.join(repo, 'firmware-archive');
  if (fs.existsSync(path.join(src, 'manifest.json'))) {
    console.log('• bundling firmware-archive');
    fs.cpSync(src, path.join(appDir, 'firmware-archive'), { recursive: true });
  } else {
    console.warn('  (no firmware-archive found at ' + src + ' — skipping)');
  }
}

console.log('• generating icons');
execSync('node ' + JSON.stringify(path.join(desktop, 'make-icon.mjs')), { stdio: 'inherit' });

console.log('build complete → ' + appDir + (withFirmware ? ' (with firmware)' : ''));
