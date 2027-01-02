#!/usr/bin/env bash
# A screen with a window manager, then a command on it. screen.sh muffin|kwin_x11|openbox|wayland COMMAND…
set -u
export SCREEN=$1; shift
export LIBGL_ALWAYS_SOFTWARE=1 SHOTS=${SHOTS:-/tmp/shots}; mkdir -p "$SHOTS"
if [ "$SCREEN" != wayland ]; then
  exec xvfb-run -a -s "-screen 0 1600x1000x24 +extension GLX +extension RANDR" dbus-run-session -- bash -c '
    printf "\n" | gnome-keyring-daemon --unlock --components=secrets > /dev/null 2>&1
    case $SCREEN in muffin) export XDG_CURRENT_DESKTOP=X-Cinnamon;; kwin_x11) export XDG_CURRENT_DESKTOP=KDE;; esac
    export XDG_SESSION_TYPE=x11; options=--replace; [ $SCREEN = muffin ] && options="--x11 --replace"
    $SCREEN $options > "$SHOTS/wm.txt" 2>&1 & sleep 6; wmctrl -m | head -1 | grep Name || { echo "FAIL: no window manager"; cat "$SHOTS/wm.txt"; exit 1; }
    python3 .bench/says.py &
    "$@"; code=$?; exit $code' x "$@"
fi
export XDG_RUNTIME_DIR=$(mktemp -d) XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=KDE KWIN_SCREENSHOT_NO_PERMISSION_CHECKS=1
chmod 700 "$XDG_RUNTIME_DIR"; unset DISPLAY GDK_BACKEND
cp /usr/bin/kwin_wayland /tmp/kwin_wayland   # without the capability a runner may not give
dbus-run-session -- bash -c '
  /tmp/kwin_wayland --virtual --no-lockscreen --width 1600 --height 1000 > "$SHOTS/wm.txt" 2>&1 & kwin=$!
  for i in $(seq 40); do [ -S "$XDG_RUNTIME_DIR/wayland-0" ] && break; sleep .5; done; sleep 2
  export WAYLAND_DISPLAY=wayland-0
  printf "\n" | gnome-keyring-daemon --unlock --components=secrets > /dev/null 2>&1
  python3 .bench/says.py & "$@"; code=$?; kill $kwin; exit $code' x "$@"
