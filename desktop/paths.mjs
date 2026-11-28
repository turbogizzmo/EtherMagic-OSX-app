// Where packaged builds go. Deliberately outside the project: when the repo
// lives in an iCloud-synced folder (Documents, Desktop), macOS keeps stamping
// extended attributes on the output and codesign then refuses to sign it.
// Override with EM_DIST_DIR.
import os from 'node:os';
import path from 'node:path';

export const distDir = process.env.EM_DIST_DIR || path.join(os.homedir(), 'Library', 'Caches', 'ethermagic-desktop', 'dist');
export const appName = 'EtherMagic.app';
export const builtApp = path.join(distDir, `mac-${process.arch}`, appName);
export const installedApp = path.join('/Applications', appName);
