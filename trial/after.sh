#!/usr/bin/env bash
# Does every press into Discord's surface arrive, and does a call end? In the real app, with two window managers.
S=$1; sudo apt-get install -y libayatana-appindicator3-1 webkit2gtk-driver x11-utils xclip gnome-keyring libxdo3 python3-pil muffin cinnamon-settings-daemon cinnamon-desktop-data libnotify4 > /dev/null; sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 > /dev/null
for wm in "muffin --x11" openbox; do
  echo "== $wm"; mkdir -p "$S/${wm%% *}/files"
  timeout 1300 xvfb-run -a -s "-screen 0 1400x900x24 +extension GLX" dbus-run-session -- bash -c 'printf "\n" | gnome-keyring-daemon --unlock --components=secrets > /dev/null 2>&1; LIBGL_ALWAYS_SOFTWARE=1 '"$wm"' > "$0/wm.txt" 2>&1 & sleep 4; node trial/rounds.mjs "$1" "$0"; pkill -x wabi-desktop; sleep 4; pkill -9 -x wabi-desktop; sleep 1; node trial/files.mjs "$1" "$0/files"' "$S/${wm%% *}" "$PWD/app/usr/bin/wabi-desktop" 2>&1 | grep -v "^$" | tee -a "$S/after.txt"
done
