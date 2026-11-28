// Installs the packaged app into /Applications, replacing any existing copy.
// Quits a running EtherMagic first.   Usage: node install.mjs [path/to/EtherMagic.app]
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { builtApp, installedApp } from './paths.mjs';

const src = process.argv[2] || builtApp;
if (!fs.existsSync(src)) {
  console.error(`install: no build at ${src} — run "npm run dist" first`);
  process.exit(1);
}
execFileSync('codesign', ['--verify', '--deep', '--strict', src], { stdio: 'inherit' });

const bundleId = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', `${src}/Contents/Info.plist`], { encoding: 'utf8' }).trim();
const running = () => spawnSync('pgrep', ['-f', `${installedApp}/Contents/MacOS/`]).status === 0;
if (running()) {
  console.log('install: quitting the running app');
  spawnSync('osascript', ['-e', `tell application id "${bundleId}" to quit`], { stdio: 'ignore' });
  for (let i = 0; i < 20 && running(); i++) spawnSync('/bin/sleep', ['0.5']);
  if (running()) {
    console.error('install: EtherMagic is still running — quit it from the menu bar and retry');
    process.exit(1);
  }
}

// Copy next to the destination first, so a failed copy never leaves /Applications without the app.
const staged = `${installedApp}.new`;
fs.rmSync(staged, { recursive: true, force: true });
execFileSync('ditto', [src, staged]);
fs.rmSync(installedApp, { recursive: true, force: true });
fs.renameSync(staged, installedApp);
execFileSync('codesign', ['--verify', '--deep', '--strict', installedApp], { stdio: 'inherit' });
console.log(`install: ${installedApp} replaced and verified`);
