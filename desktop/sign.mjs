// Signs the packaged .app with a stable, locally-created self-signed identity
// ("EtherMagic Self-Signed"), so the app's code requirement stays the same
// across rebuilds. Run automatically by the afterPack hook during `npm run dist`;
// can also be run by hand on any copy of the app.
//
// Not Apple-notarized. If the identity is missing (e.g. a fresh machine),
// signing is skipped with a note and the ad-hoc signature stays; see README for
// recreating it.
import { execSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { builtApp } from './paths.mjs';

const IDENTITY_NAME = 'EtherMagic Self-Signed';
const appPath = process.argv[2] || builtApp;

if (!fs.existsSync(appPath)) {
  console.error('sign: app not found at ' + appPath);
  process.exit(1);
}

// Resolve the signing identity's SHA-1 by name (machine-specific hash).
let hash;
try {
  const out = execSync('security find-identity -p codesigning', { encoding: 'utf8' });
  const line = out.split('\n').find((l) => l.includes(IDENTITY_NAME));
  hash = line && line.match(/\b([0-9A-F]{40})\b/)?.[1];
} catch { /* fall through */ }

if (!hash) {
  console.warn(`sign: identity "${IDENTITY_NAME}" not found in the login keychain — leaving the ad-hoc signature in place.`);
  console.warn('      (See README for recreating it.)');
  process.exit(0);
}
console.log(`sign: using ${IDENTITY_NAME} (${hash})`);

// 1) Strip every extended attribute (incl. stubborn com.apple.FinderInfo) that
//    codesign rejects as "detritus". Done per-entry; bulk xattr -cr can miss some.
execSync(`xattr -cr ${JSON.stringify(appPath)}`, { stdio: 'ignore' });
execSync(`find ${JSON.stringify(appPath)} -print0 | xargs -0 xattr -c 2>/dev/null || true`, { stdio: 'ignore' });
execSync(`find ${JSON.stringify(appPath)} -name '._*' -delete 2>/dev/null || true`, { stdio: 'ignore' });

function sign(target, deep) {
  const args = ['--force', '--timestamp=none'];
  if (deep) args.push('--deep');
  args.push('-s', hash, target);
  execFileSync('codesign', args, { stdio: 'pipe' });
}

// 2) Sign nested frameworks and helper apps inside-out, then the main bundle.
const fw = path.join(appPath, 'Contents', 'Frameworks');
if (fs.existsSync(fw)) {
  for (const name of fs.readdirSync(fw)) {
    if (name.endsWith('.framework') || name.endsWith('.app')) {
      const item = path.join(fw, name);
      try { sign(item, true); console.log('  signed ' + name); }
      catch (e) { console.error('  FAILED ' + name + ': ' + (e.stderr?.toString() || e.message)); process.exit(1); }
    }
  }
}
sign(appPath, false);

// 3) Verify strictly.
execFileSync('codesign', ['--verify', '--strict', '--verbose=2', appPath], { stdio: 'inherit' });
const info = execFileSync('codesign', ['-dv', '--verbose=2', appPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).toString?.() ||
             execSync(`codesign -dv --verbose=2 ${JSON.stringify(appPath)} 2>&1`, { encoding: 'utf8' });
console.log('sign: done — ' + (info.match(/Authority=.*/)?.[0] || 'signed'));
