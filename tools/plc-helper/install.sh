#!/bin/sh
# Installs the read-only powerline helper. Run with sudo:
#
#   sudo sh tools/plc-helper/install.sh /path/to/open-plc-utils
#
# What it does, and nothing else:
#   1. copies plcstat, plctone, plctool (built from Qualcomm's open-plc-utils)
#      and the plc-query wrapper into /Library/EtherMagicPLC, owned by root;
#   2. adds /etc/sudoers.d/ethermagic-plc so YOUR user may run that one wrapper
#      as root without a password. The wrapper only issues read-only queries.
#
# Undo with: sudo sh tools/plc-helper/uninstall.sh
set -eu
[ "$(id -u)" -eq 0 ] || { echo "run this with sudo" >&2; exit 1; }
WHO=${SUDO_USER:-}
[ -n "$WHO" ] && [ "$WHO" != root ] || { echo "run via sudo from your own account" >&2; exit 1; }
case "$WHO" in *[!A-Za-z0-9._-]*) echo "unexpected user name" >&2; exit 1 ;; esac
SRC=${1:?usage: sudo sh install.sh /path/to/open-plc-utils}
HERE=$(cd "$(dirname "$0")" && pwd)
DEST=/Library/EtherMagicPLC
RULE=/private/etc/sudoers.d/ethermagic-plc

for t in plcstat plctone plctool; do
  [ -x "$SRC/plc/$t" ] || { echo "missing $SRC/plc/$t - build it first: make -C $SRC/plc $t" >&2; exit 1; }
done

install -d -o root -g wheel -m 755 "$DEST"
for t in plcstat plctone plctool; do install -o root -g wheel -m 755 "$SRC/plc/$t" "$DEST/$t"; done
install -o root -g wheel -m 755 "$HERE/plc-query" "$DEST/plc-query"

TMP=$(mktemp /private/tmp/ethermagic-plc.XXXXXX)
printf '# EtherMagic dashboard: read-only powerline queries\n%s ALL=(root) NOPASSWD: %s/plc-query\n' "$WHO" "$DEST" > "$TMP"
visudo -cf "$TMP" >/dev/null || { rm -f "$TMP"; echo "sudoers rule failed validation; nothing changed" >&2; exit 1; }
install -o root -g wheel -m 440 "$TMP" "$RULE"
rm -f "$TMP"

echo "Installed $DEST (root-owned) and $RULE for user $WHO."
echo "Test: sudo -n $DEST/plc-query topology en0"
