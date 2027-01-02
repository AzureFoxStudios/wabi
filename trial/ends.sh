#!/usr/bin/env bash
# Does all of Discord end with Wabi?
S=$1; sudo apt-get install -y libayatana-appindicator3-1 webkit2gtk-driver x11-utils xclip gnome-keyring libxdo3 python3-pil muffin cinnamon-settings-daemon cinnamon-desktop-data libnotify4 wmctrl > /dev/null; sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 > /dev/null
timeout 900 xvfb-run -a -s "-screen 0 1400x900x24 +extension GLX" dbus-run-session -- bash -c 'printf "\n" | gnome-keyring-daemon --unlock --components=secrets > /dev/null 2>&1; LIBGL_ALWAYS_SOFTWARE=1 openbox > /dev/null 2>&1 & sleep 3; node trial/ends.mjs "$1" "$0"' "$S" "$PWD/app/usr/bin/wabi-desktop" 2>&1 | grep -v "^$" | tee -a "$S/ends.txt"
