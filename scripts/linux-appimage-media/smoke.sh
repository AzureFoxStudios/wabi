#!/usr/bin/env bash
# Does the finished AppImage hear a microphone, make sound and play a video on a computer that has nothing for it?
#
#   smoke.sh path/to/Wabi.AppImage       needs pulseaudio, xvfb, dbus and gstreamer1.0-tools with the good plugins
#
# The microphone is made up (a tone of 440 Hz) and lives on a sound server of its own, like everything else here.
set -euo pipefail
appimage="$(realpath "${1:?Usage: smoke.sh path/to/Wabi.AppImage}")"
here="$(dirname "$(realpath "$0")")"
work="$(mktemp -d)"
export HOME="$work/home" XDG_RUNTIME_DIR="$work/run"
mkdir -p "$HOME" "$XDG_RUNTIME_DIR" "$work/nothing"
chmod 700 "$XDG_RUNTIME_DIR"
trap 'pulseaudio --kill 2>/dev/null || true; rm -rf "$work"' EXIT
pulseaudio --daemonize=yes --exit-idle-time=-1 -n -L module-native-protocol-unix \
	-L 'module-sine-source source_name=microphone frequency=440' -L 'module-null-sink sink_name=ears'
gst-launch-1.0 -q videotestsrc num-buffers=75 ! video/x-raw,width=320,height=180,framerate=25/1 ! vp8enc ! webmmux ! filesink location="$work/video.webm"

cd "$work"
"$appimage" --appimage-extract > /dev/null
export APPDIR="$work/squashfs-root"
# The parts of this machine do not count: other systems have none, or newer ones that do not fit.
# If the app brings its own, its start script says where they are.
export GST_PLUGIN_SYSTEM_PATH_1_0="$work/nothing" GST_REGISTRY_1_0="$work/registry"
set +eu
for hook in "$APPDIR"/apprun-hooks/*.sh; do . "$hook"; done
set -eu
echo "$(find "$APPDIR" -path '*gstreamer-1.0*' -name '*.so' | wc -l) media parts in the AppImage"
cd "$APPDIR/usr" # the engine looks for its own helpers from here
timeout 180 xvfb-run -a dbus-run-session -- env LD_LIBRARY_PATH="$APPDIR/usr/lib" ENGINE="$APPDIR/usr/lib" \
	python3 "$here/window.py" "$work/video.webm" 2> "$work/said" || { status=$?; sort "$work/said" | uniq -c | sort -rn | head -n 20 | cut -c1-240; exit "$status"; }
