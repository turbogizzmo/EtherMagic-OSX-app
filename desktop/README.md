# EtherMagic — macOS menu-bar app

Wraps the EtherMagic dashboard (Fastify backend + React web UI) in a native
`.app` that lives in the menu bar. Launching it starts the backend bound to
`127.0.0.1:4000` (or another free port if 4000 is taken) and opens the
dashboard in a window; closing the window keeps it running in the menu bar.

Because it's bound to loopback, no access key is needed, and the browser's
cross-origin checks are satisfied automatically.

## Develop / run

```bash
cd desktop
npm install
npm run dev        # builds the payload, then launches via Electron
npm test           # tests for the packaging hook
```

## Package and install

```bash
npm run dist         # lean build: EtherMagic.app and a .dmg
npm run dist:full    # same, but bundles the firmware-archive into the app
npm run install-app  # quit the running app and replace /Applications/EtherMagic.app
```

Output goes to `~/Library/Caches/ethermagic-desktop/dist/` (override with
`EM_DIST_DIR`), not into the project. When the repo sits in an iCloud-synced
folder such as Documents, macOS keeps stamping extended attributes on build
output and `codesign` then refuses to sign it.

During packaging the `afterPack` hook (`after-pack.cjs`):

1. gives the app's executables their own Mach-O UUID (see
   [LOCAL_NETWORK_ISSUE.md](LOCAL_NETWORK_ISSUE.md) for why this matters), and
2. signs the app with the self-signed identity via `sign.mjs`, so the `.dmg`
   contains the signed app.

### Signing identity

`sign.mjs` looks for a code-signing identity named **EtherMagic Self-Signed**
in the login keychain. Create it once in Keychain Access → Certificate
Assistant → Create a Certificate (Identity Type: Self-Signed Root, Certificate
Type: Code Signing). Without it the app keeps an ad-hoc signature, which still
runs on the machine that built it.

The app is not notarized, so on another Mac the first launch needs
right-click → **Open** (or *System Settings → Privacy & Security → Open Anyway*).

## Notes

- **Local Network permission:** the first launch asks to "find devices on your
  local network". Discovery and the connection to the masters need it.
- **TLS to the masters:** Electron's TLS library rejects the masters'
  certificate, so the control connection runs through the system's
  `/usr/bin/openssl` instead. The certificate is pinned on first contact.
- **Firmware:** flashing works from the app. The dashboard stays on loopback
  and a separate listener serving only the firmware files is opened on the LAN
  at the first flash request. The archive is read when found next to the repo
  (`../firmware-archive`), bundled via `dist:full`, or pointed at with
  `EM_FIRMWARE_DIR`.
- **Writable data:** history, sessions, certificate pins and the access key are
  written under `~/Library/Application Support/ethermagic-desktop/`, never
  inside the app bundle.
- **Menu:** Open Dashboard · Open in Browser · Copy URL · Start at Login ·
  Reload Dashboard · Quit.
- **Port:** `EM_PORT` sets the preferred port.
