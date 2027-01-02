#!/usr/bin/env bash
# The question and other workspaces, in openbox and in the whole Cinnamon.
S=$1; sudo apt-get install -y libayatana-appindicator3-1 webkit2gtk-driver x11-utils xclip gnome-keyring libxdo3 python3-pil muffin cinnamon-settings-daemon cinnamon-desktop-data libnotify4 cinnamon wmctrl > /dev/null; sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 > /dev/null
for wm in cinnamon; do
  W="$S/$wm"; echo "== $wm" | tee -a "$S/spaces.txt"; mkdir -p "$W"
  timeout 800 xvfb-run -a -s "-screen 0 1400x900x24 +extension GLX" dbus-run-session -- bash -c 'printf "\n" | gnome-keyring-daemon --unlock --components=secrets > /dev/null 2>&1; gsettings set org.cinnamon number-workspaces 3; gsettings set org.cinnamon.desktop.wm.preferences num-workspaces 3; export XDG_CURRENT_DESKTOP=X-Cinnamon XDG_SESSION_TYPE=x11; LIBGL_ALWAYS_SOFTWARE=1 '"$wm"' > "$0/wm.txt" 2>&1 & sleep 15; wmctrl -m | head -1; import -window root "$0/00-desktop.png"; node trial/spaces.mjs "$1" "$0"' "$W" "$PWD/app/usr/bin/wabi-desktop" 2>&1 | grep -v "^$" | tee -a "$S/spaces.txt"
done
