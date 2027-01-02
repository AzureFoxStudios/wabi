#!/usr/bin/env bash
# What Discord's page gets from the helper without anybody saying yes. Three rounds: before, now, and now without a window manager.
sudo apt-get install -y xclip libnss3 libgbm1 libasound2t64 > /dev/null; sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 > /dev/null
curl -sSL -o e.zip https://github.com/electron/electron/releases/download/v45.8.3/electron-v45.8.3-linux-x64.zip; mkdir e && unzip -q e.zip -d e
cp -r src-tauri/discord-page now; cp -r now before; cp trial/old-main.js before/main.js
for round in before:openbox now:openbox; do
  echo "== ${round/:/, window manager: }" | tee -a "$1/rights.txt"
  WM=${round#*:} PAGE=$PWD/${round%%:*} xvfb-run -a -s "-screen 0 1400x900x24" dbus-run-session -- bash -c '$WM & sleep 1; D=$(mktemp -d); XDG_SESSION_TYPE=x11 WAYLAND_DISPLAY= node trial/rights.mjs e/electron "$PAGE" "$D" "$0"' "$1" 2>&1 | grep -vE "portal|dbus|dbind|^$|pw.conf|menu|threads" | tee -a "$1/rights.txt"
done
