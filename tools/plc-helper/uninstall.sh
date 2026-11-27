#!/bin/sh
# Removes the powerline helper and its sudo rule. Run with sudo.
set -eu
[ "$(id -u)" -eq 0 ] || { echo "run this with sudo" >&2; exit 1; }
rm -f /private/etc/sudoers.d/ethermagic-plc
rm -f /Library/EtherMagicPLC/plcstat /Library/EtherMagicPLC/plctone /Library/EtherMagicPLC/plctool /Library/EtherMagicPLC/plc-query
rmdir /Library/EtherMagicPLC 2>/dev/null || true
echo "Removed the EtherMagic powerline helper."
