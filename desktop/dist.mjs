// Builds the payload, then packages EtherMagic.app (and a .dmg) into distDir.
// The afterPack hook gives the app its own Mach-O UUIDs and signs it, so the
// .dmg contains the signed app.   Usage: node dist.mjs [--with-firmware]
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { distDir, builtApp } from './paths.mjs';

const here = import.meta.dirname;
const run = (cmd, args) => execFileSync(cmd, args, { cwd: here, stdio: 'inherit' });

run(process.execPath, ['build.mjs', ...process.argv.slice(2)]);
run(path.join(here, 'node_modules', '.bin', 'electron-builder'), ['--mac', `-c.directories.output=${distDir}`]);
console.log(`\ndist: ${builtApp}\n      install it with: npm run install-app`);
