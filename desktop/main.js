// EtherMagic Dashboard — macOS menu-bar app.
// Runs the Fastify backend in the Electron main process (imported, not forked),
// bound to localhost, then opens the dashboard in a window. Lives in the menu
// bar; closing the window keeps it running.
//
// LAN access (UDP discovery, the control connection to the masters) is gated by
// the macOS Local Network permission, which the user grants to "EtherMagic" at
// the first launch. For that prompt to appear at all the app's executables need
// their own Mach-O UUID — see after-pack.cjs.
'use strict';
const { app, BrowserWindow, Tray, Menu, nativeImage, shell, clipboard, dialog } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const net = require('node:net');

const PREFERRED_PORT = Number(process.env.EM_PORT || 4000);
let BASE = `http://127.0.0.1:${PREFERRED_PORT}`; // settled in startServer()

const packaged = app.isPackaged;
// The built payload (server.mjs, web/, optional firmware-archive/) lives next
// to this file in dev, and under Resources/app in the packaged .app.
const resDir = packaged ? path.join(process.resourcesPath, 'app') : path.join(__dirname, 'app');
const serverEntry = path.join(resDir, 'server.mjs');
const webDist = path.join(resDir, 'web');

let tray = null;
let win = null;
let serverStarted = false;
let quitting = false;

function firmwareDir() {
  const candidates = [
    process.env.EM_FIRMWARE_DIR,
    path.join(resDir, 'firmware-archive'), // bundled (build:full)
    path.resolve(__dirname, '..', '..', 'firmware-archive'), // dev: repo sibling
  ].filter(Boolean);
  for (const d of candidates) {
    try {
      if (fs.existsSync(path.join(d, 'manifest.json'))) return d;
    } catch { /* ignore */ }
  }
  return null;
}

function trayImage() {
  const p = path.join(__dirname, 'assets', 'trayTemplate.png');
  try {
    if (fs.existsSync(p)) {
      const img = nativeImage.createFromPath(p);
      if (!img.isEmpty()) {
        img.setTemplateImage(true);
        return img;
      }
    }
  } catch { /* fall through */ }
  return nativeImage.createEmpty();
}

/** The preferred port if it is free on loopback, otherwise any free one. */
function pickPort(preferred) {
  const tryListen = (port) => new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(null));
    s.listen(port, '127.0.0.1', () => {
      const got = s.address().port;
      s.close(() => resolve(got));
    });
  });
  return tryListen(preferred).then((p) => p ?? tryListen(0));
}

async function startServer() {
  if (serverStarted) return;
  const port = await pickPort(PREFERRED_PORT);
  if (!port) throw new Error('no free local port for the dashboard');
  BASE = `http://127.0.0.1:${port}`;

  // The server bundle reads its config from the environment at import time, so
  // set it BEFORE importing. It binds 127.0.0.1 (loopback requests skip the
  // access key). Everything it writes goes to the user data folder, never into
  // the signed app bundle.
  const data = app.getPath('userData');
  process.env.EM_EMBEDDED = '1'; // a failed start rejects `ready` instead of exiting the process
  process.env.PORT = String(port);
  process.env.HOST = '127.0.0.1';
  process.env.WEB_DIST = webDist;
  process.env.HISTORY_DIR = path.join(data, 'history');
  process.env.SESSIONS_FILE = path.join(data, 'sessions.json');
  process.env.PINS_FILE = path.join(data, 'pins.json');
  process.env.DASHBOARD_KEY_FILE = path.join(data, 'dashboard-key');
  process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'info';
  const fw = firmwareDir();
  if (fw) process.env.FIRMWARE_DIR = fw;

  // Import (not fork) so the backend runs in-process. The ESM bundle starts on
  // import and exports `ready`, which settles once it is listening (or failed).
  const server = await import(pathToFileURL(serverEntry).href);
  await server.ready;
  serverStarted = true;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 900,
    minHeight: 600,
    title: 'EtherMagic',
    show: false,
    backgroundColor: '#0b1620',
    webPreferences: { contextIsolation: true },
  });
  win.loadURL(BASE);
  win.once('ready-to-show', () => win.show());
  win.on('close', (e) => {
    if (!quitting) { e.preventDefault(); win.hide(); }
  });
  win.on('closed', () => { win = null; });
}

function showWindow() {
  if (!win) createWindow();
  else { win.show(); win.focus(); }
}

function reloadDashboard() {
  // The backend runs in this process and cannot be re-imported; reloading the
  // window re-fetches the dashboard, which is what "reload" usefully means here.
  if (win) win.reload();
  else showWindow();
}

function createTray() {
  tray = new Tray(trayImage());
  if (tray.getTitle !== undefined && trayImage().isEmpty()) tray.setTitle(' EM');
  tray.setToolTip('EtherMagic Dashboard');
  const menu = Menu.buildFromTemplate([
    { label: 'Open Dashboard', click: showWindow },
    { label: 'Open in Browser', click: () => shell.openExternal(BASE) },
    { label: `Copy URL (${BASE})`, click: () => clipboard.writeText(BASE) },
    { type: 'separator' },
    {
      label: 'Start at Login',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
    },
    { label: 'Reload Dashboard', click: reloadDashboard },
    { type: 'separator' },
    { label: 'Quit EtherMagic', accelerator: 'Command+Q', click: () => { quitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', showWindow);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);

  app.whenReady().then(async () => {
    try {
      await startServer();
    } catch (e) {
      dialog.showErrorBox('EtherMagic', `The dashboard backend failed to start:\n${e && e.stack ? e.stack : e}`);
      app.quit();
      return;
    }
    createTray();
    createWindow();
  });

  app.on('activate', showWindow);
  app.on('window-all-closed', () => { /* keep running in the menu bar */ });
  app.on('before-quit', () => {
    quitting = true; // backend runs in this process and exits with the app
  });
}
