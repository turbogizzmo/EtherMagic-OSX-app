# macOS never showed the Local Network prompt — cause and fix

Kept as a record, because the cause is easy to miss and affects any Electron
app that needs LAN access on macOS 15 or later.

## Symptom

The packaged app bound `UDP *:10001` but heard no beacons, and every connection
to the master failed with `EHOSTUNREACH`. macOS never showed the "find devices
on your local network" prompt and EtherMagic never appeared under System
Settings → Privacy & Security → Local Network. The same server code worked from
a terminal.

## Cause

macOS identifies programs for Local Network privacy by the Mach-O `LC_UUID` of
their main executable as well as by bundle id. electron-builder copies the
prebuilt Electron binaries unchanged, so every app on the same Electron version
carries the same UUID. EtherMagic's executable shared its UUID with stock
`com.github.Electron` (from `electron .` dev runs) and with its own earlier
bundle id. With several identities mapped to one UUID, macOS created a record
for the app but never asked the question, leaving it denied by default.

Things that did **not** matter, despite a day of trying them: the bundle id,
ad-hoc versus self-signed signing, running the server in the main process
versus a child process, unicast versus broadcast sends, and TCP "nudges".

## Fix

`after-pack.cjs` rewrites the `LC_UUID` of the main executable and the helpers
to a value derived from the bundle id and executable name, then re-signs. With
its own UUID the app got a fresh record and the prompt appeared at the next
launch.

## How to inspect the state

Local Network decisions are not in TCC (so `tccutil` cannot see or reset them).
They live in world-readable plists:

```bash
plutil -p /Library/Preferences/com.apple.networkextension.plist | grep -n ethermagic
```

```bash
plutil -p /Library/Preferences/com.apple.networkextension.uuidcache.plist | grep -A3 ethermagic
```

In the first file, a record with `MulticastPreferenceSet => false` has never
been answered; such records are hidden from the Settings list. The second file
shows which UUIDs each bundle id is mapped to. To read an executable's UUID:

```bash
otool -l /Applications/EtherMagic.app/Contents/MacOS/EtherMagic | grep -A2 LC_UUID
```

There is no supported way to reset one app's Local Network state.

## Related: TLS to the master

Once LAN access worked, sign-in failed with `KEY_USAGE_BIT_INCORRECT`.
Electron's Node uses BoringSSL, which rejects the master's certificate (a
CA-style certificate used as a server certificate) even with
`rejectUnauthorized: false`. The control channel therefore falls back to the
system's `/usr/bin/openssl s_client`; see `server/src/control.ts`.
