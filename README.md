# EtherMagic for macOS

[![CI](https://github.com/turbogizzmo/EtherMagic-OSX-app/actions/workflows/ci.yml/badge.svg)](https://github.com/turbogizzmo/EtherMagic-OSX-app/actions/workflows/ci.yml)

A macOS menu-bar app and self-hosted web dashboard to **monitor, control and
support** redeployed Ubiquiti EtherMagic / UniFi PLC devices (the powerline
"switch" masters and their endpoints), built fresh to replace the discontinued
2017 Android app.

It comes in two forms that share one codebase:

- **Menu-bar app** (`desktop/`): a native `EtherMagic.app` that runs the
  dashboard on this Mac and opens it in a window. See
  [desktop/README.md](desktop/README.md) to build and install it.
- **Standalone server** (`server/` + `web/`): the same dashboard run with
  Node.js on macOS or Linux and opened in a browser. Covered below.

It speaks the devices' real protocol, reverse-engineered from the decompiled
legacy app:

- **Discovery**: Ubiquiti UDP TLV beacons on port 10001 (`PLCPOE` /
  `ETHERMAGIC-SWITCH`).
- **Control**: one JSON command line → one JSON response line over TLS on the
  master's port 443 (self-signed certificate, pinned on first contact), legacy
  plaintext on 8080.
- **Support**: the master pulls signed firmware images from a URL, so this app
  serves the images straight from your local `firmware-archive/` and hands the
  device the link + md5.

This is an independent project. It is not affiliated with or endorsed by
Ubiquiti, and it ships no vendor firmware; you supply your own archive of
images.

## Install the macOS app

There are no prebuilt downloads yet, so build it on the Mac that will run it
(Node.js 20.11+ and Xcode's command-line tools):

```bash
git clone https://github.com/turbogizzmo/EtherMagic-OSX-app.git
cd EtherMagic-OSX-app
npm install
cd desktop
npm install
npm run dist
npm run install-app
```

Launch **EtherMagic** from Applications and allow the "find devices on your
local network" prompt at the first start. Signing, the firmware bundle and the
other options are described in [desktop/README.md](desktop/README.md).

## What it does

| Area | Features |
|---|---|
| **Monitor** | Live master list, endpoint inventory, PLC link quality (tx/rx + rating), PoE state, pairing status, firmware versions, uptime |
| **Control** | Rename master/endpoints, Locate blink, endpoint LEDs on/off, per-port PoE (Off/24V/48V), pairing, reboot, factory reset |
| **Support** | Flash master firmware, BLE firmware, and endpoint PLC firmware + regional PIB — all from the archived Ubiquiti-signed images, behind typed confirmations |

## Requirements

- Node.js 20.11+ (built on 26)
- For firmware flashing only: a `firmware-archive/` folder next to the repo
  holding the vendor images and a `manifest.json` (auto-detected; override with
  `FIRMWARE_DIR`). It is not part of this repository. Everything else works
  without it.

## Run against real hardware

```bash
npm install
npm run build        # build the web UI
npm start            # serves UI + API on http://localhost:4000
```

Open http://localhost:4000. Masters on the same LAN appear automatically; for one
on another subnet, add it by IP. The host running this must be able to reach the
masters on UDP/10001 and TCP/443.

By default the server listens on **localhost only**. To open the dashboard from
another device, start it with `HOST=0.0.0.0 npm start`. Firmware flashing works
either way: the masters pull images from this host, so when the dashboard is on
localhost a separate listener that serves only the firmware files is opened on
the LAN the first time you flash. The firmware link uses this host's address on
the master's own subnet; override with `HOST_LAN_IP`.

### Dev mode (hot reload)

```bash
npm install
npm run dev          # server on :4000, Vite UI on :5173
```

## Try it with the built-in simulator (no hardware)

A virtual master with three endpoints that speaks the real protocol:

```bash
npm install
# terminal 1 — virtual device (TLS control on :8443, beacons to 127.0.0.1)
npm run sim
# terminal 2 — dashboard pointed at the simulator's control port
CONTROL_PORT=8443 npm run dev
```

Open http://localhost:5173, select the discovered **Garage PLC** master, sign in
with password `ubnt`, and exercise monitoring, control and (simulated) firmware
flashing. Override the sim with `SIM_PORT` / `SIM_PASSWORD`.

## Tests

```bash
npm test             # unit tests + an end-to-end run of the server against the simulator
npm run typecheck    # TypeScript check for server and web (vite build does not typecheck)
```

The end-to-end test starts its own server and simulator on free local ports with
discovery off and temporary session/history files, so it is safe to run while
the real dashboard is up.

## Configuration

| Env | Default | Purpose |
|---|---|---|
| `PORT` | `4000` | API + UI + firmware host port |
| `DASHBOARD_TOKEN` | generated | access key other devices must enter (see Security) |
| `ALLOWED_HOSTS` | — | extra hostnames (comma-separated) the dashboard may be reached by |
| `HOST` | `127.0.0.1` | bind address. Localhost by default so the dashboard isn't exposed on the LAN. Set `0.0.0.0` to open it from other devices |
| `FIRMWARE_DIR` | auto | path to `firmware-archive` |
| `HOST_LAN_IP` | auto | IP the masters use to pull firmware (default: this host's address on the master's subnet) |
| `FW_PORT` | random | port of the firmware-only LAN listener used when bound to localhost |
| `CONTROL_PORT` | `443` | master control port (set `8443` for the sim) |
| `CONTROL_TLS` | `1` | set `0` for the legacy plaintext (:8080) path |
| `HISTORY` | `1` | set `0` to stop the background link-history sampler |
| `HISTORY_INTERVAL_S` | `60` | seconds between history readings (minimum 15) |
| `HISTORY_DAYS` | `30` | days of link history to keep |
| `HISTORY_DIR` | `server/data` | where history and events are stored |
| `DISCOVERY` | `1` | set `0` to skip UDP discovery (add masters by IP) |
| `SESSIONS_FILE` | `server/.sessions.json` | where device session tokens are kept |
| `PINS_FILE` | `server/.pins.json` | where each master's pinned TLS certificate fingerprint is kept |
| `DASHBOARD_KEY_FILE` | `server/.dashboard-key` | where the generated access key is kept |

> **Firmware flashing & the bind address:** the master pulls firmware images from this host over HTTP. With `HOST=0.0.0.0` it uses the dashboard's own `/fw/` route. With the default localhost bind, a second listener is opened on the LAN at the first flash request; it answers only `GET` for the exact image files in the archive and stays up until the server stops.

## Direct powerline chip readings (optional)

The adapters' Qualcomm chips know things the master's API doesn't expose: one
device address behind each adapter, and how many data blocks each link loses.
Reading them means sending HomePlug AV management frames, which needs root, so
it is an opt-in, one-time setup:

```bash
git clone https://github.com/qca/open-plc-utils && make -C open-plc-utils/plc plcstat plctone plctool
sudo sh tools/plc-helper/install.sh "$PWD/open-plc-utils"
```

That installs the three tools plus `tools/plc-helper/plc-query` into
`/Library/EtherMagicPLC` (root-owned) and lets your account run that one
wrapper through `sudo` without a password. The wrapper accepts only read-only
queries — it cannot change settings, keys or firmware. Remove it with
`sudo sh tools/plc-helper/uninstall.sh`. Set `PLC_HELPER=0` to keep the
dashboard from using it. macOS only as written.

## History and events

While the server is running and signed in to a master, it reads the link table
once a minute (a read-only command) and stores each endpoint's link rate and
SNR in `server/data/`. The dashboard charts 1 hour to 30 days of it and lists
detected events: master reboots and outages, endpoints joining or leaving, and
PoE, firmware, Ethernet and uplink changes. Nothing is recorded while the server
is stopped.

## Security

- The dashboard can reboot, reset and flash hardware, so its API is locked down:
  requests must arrive with a `Host` this machine answers to (blocks DNS
  rebinding) and, from a browser, a same-site `Origin` (blocks other web pages
  from driving it). Reaching it through a custom hostname or reverse proxy needs
  `ALLOWED_HOSTS`.
- From the host machine itself no key is needed. Any **other** device must enter
  the access key: `DASHBOARD_TOKEN` if set, otherwise one generated into
  `server/.dashboard-key` and printed in the startup log when `HOST` is not
  localhost. Behind a reverse proxy every request looks local, so put your own
  authentication in front.
- `/fw/` is deliberately open so masters can pull firmware; it serves only the
  public vendor images in the archive.
- Device session tokens are stored in `server/.sessions.json` (owner-readable only).
- The masters use a self-signed TLS certificate and only obfuscate the password
  inside the session, so the certificate is pinned on first contact. If a master
  later presents a different one, nothing is sent and sign-in asks whether to
  trust the new certificate (expected only after replacing or re-flashing a unit).

## Safety notes

- Firmware flashing is gated behind a typed `UPGRADE` confirmation; factory
  resets behind `FACTORY`. A failed powerline flash can brick an endpoint.
- The endpoint PIB sets radio-emission parameters — the NA/EU choice must match
  where the units operate (regulatory compliance).
- The masters' certificate cannot be validated the normal way, so the first
  connection to each master trusts whatever certificate it presents. Make that
  first connection on a trusted LAN segment.

## Layout

```
desktop/  Electron menu-bar app: packaging, signing and install scripts
  main.js           starts the server in-process and opens the dashboard window
  after-pack.cjs    gives the app its own Mach-O UUID, then signs it
server/   Node + Fastify API, UDP discovery, TLS control client, firmware host
  src/protocol.ts   wire protocol (mirrors the decompiled Packet.java)
  src/control.ts    TLS command client (native TLS, or the system openssl)
  src/pins.ts       certificate pinning
  src/discovery.ts  UDP beacon discovery
  src/firmware.ts   archive catalog + LAN addressing
  src/fwhost.ts     firmware-only LAN listener
  src/sim/          virtual device for hardware-free testing
web/      React + Vite dashboard UI
tools/    optional root helper for direct powerline chip readings
```

`server/src/sim/sim-key.pem` is a throwaway key for the simulator's self-signed
certificate. It protects nothing and is committed on purpose.

## Status

Used against real hardware on master firmware 1.22. A real firmware flash from
the menu-bar app and the "trust the new certificate" prompt are covered by
tests against the simulator but have not yet been exercised on a device.

## License

[MIT](LICENSE). The vendor firmware images you supply are not covered by it and
remain under their owner's terms.
