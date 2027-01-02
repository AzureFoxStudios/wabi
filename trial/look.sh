#!/usr/bin/env bash
# The real app on a screen of its own: make a place, press Discord, take pictures of the whole screen. look.sh APP SHOTS x11|wayland
set -u
export APP=$1 SHOTS=$2 SCREEN=$3
if [ "$SCREEN" = x11 ]; then
  exec xvfb-run -a -s "-screen 0 1400x900x24" dbus-run-session -- bash -c '
    printf "\n" | gnome-keyring-daemon --unlock --components=secrets > /dev/null 2>&1
    openbox & python3 trial/notes.py & sleep 1
    node trial/look.mjs "$APP" "$SHOTS"'
fi
export XDG_RUNTIME_DIR=$(mktemp -d) XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=KDE KWIN_SCREENSHOT_NO_PERMISSION_CHECKS=1 LIBGL_ALWAYS_SOFTWARE=1
chmod 700 "$XDG_RUNTIME_DIR"; unset DISPLAY GDK_BACKEND
[ "$SCREEN" = xwayland ] && export XW=--xwayland XWAYLAND_NO_GLAMOR=1 || export XW=
# Without the capability that the packaged one has: a container and a runner may not give it.
cp /usr/bin/kwin_wayland /tmp/kwin_wayland
dbus-run-session -- bash -c '
  mkdir -p /tmp/.X11-unix
  /tmp/kwin_wayland --virtual --no-lockscreen $XW --width 1400 --height 900 > "$SHOTS/kwin.txt" 2>&1 & kwin=$!
  for i in $(seq 40); do [ -S "$XDG_RUNTIME_DIR/wayland-0" ] && break; sleep .5; done; sleep 2
  export WAYLAND_DISPLAY=wayland-0
  if [ -n "$XW" ]; then for i in $(seq 30); do [ -n "$(ls /tmp/.X11-unix)" ] && break; sleep 1; done; sleep 2; ls -la /tmp/.X11-unix; pgrep -af Xwayland; ss -xl | grep X11; export DISPLAY=$(ls /tmp/.X11-unix | sed "s/X/:/" | tail -1); [ -n "$DISPLAY" ] || export DISPLAY=:0; for a in $XDG_RUNTIME_DIR/xauth_*; do export XAUTHORITY=$a; done; echo "display $DISPLAY"; xwininfo -root | head -8; python3 trial/notes.py & fi
  printf "\n" | gnome-keyring-daemon --unlock --components=secrets > /dev/null 2>&1
  node trial/look.mjs "$APP" "$SHOTS"; code=$?; kill $kwin; exit $code'
