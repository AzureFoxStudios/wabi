#!/usr/bin/env bash
# Does the finished AppImage hear a microphone, make sound and play a video on a computer that has nothing for it?
#
#   smoke.sh path/to/Wabi.AppImage
#   smoke.sh --packages        the Ubuntu packages it and ../desktop-call-smoke.mjs need beside those of parts.sh. Only for
#                              a container or a build machine: PulseAudio pushes PipeWire's sound out of the computer somebody sits at.
#
# The microphone is made up (a tone of 440 Hz) and lives on a sound server of its own, like everything else here.
set -euo pipefail
if [ "${1:-}" = --packages ]; then echo gstreamer1.0-tools pulseaudio xvfb xauth dbus binutils webkit2gtk-driver; exit; fi
appimage="$(realpath "${1:?Usage: smoke.sh path/to/Wabi.AppImage}")"
here="$(dirname "$(realpath "$0")")"
work="$(mktemp -d)"
export HOME="$work/home" XDG_RUNTIME_DIR="$work/run"
mkdir -p "$HOME" "$XDG_RUNTIME_DIR" "$work/nothing"
chmod 700 "$XDG_RUNTIME_DIR"
trap 'pulseaudio --kill 2>/dev/null || true; rm -rf "$work" || true' EXIT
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
parts=("$APPDIR"/usr/lib/gstreamer-1.0/libgst*.so)
echo "${#parts[@]} media parts in the AppImage"
wrong=0
# Without our folder the bundler takes every part of the machine it runs on, the ones under the GPL too.
strange="$(comm -23 <(printf '%s\n' "${parts[@]##*/libgst}" | sed 's/\.so$//' | sort) <("$here/parts.sh" --names | sort) | xargs)"
if [ -n "$strange" ]; then echo "In the file, but not on the list of parts.sh: $strange"; wrong=1; fi
# What is missing in the file is taken from this machine here. On somebody else's it may be another one, or none.
# These libraries are on every Linux computer with a screen, and an AppImage leaves them out for that reason.
# The last two have to fit the computer's own graphics driver and sound server, so the bundler never packs them:
# https://github.com/AppImageCommunity/pkg2appimage/blob/master/excludelist
everywhere='ld-linux.*|libc|libm|libdl|librt|libpthread|libgcc_s|libstdc\+\+|libz|libasound|libdrm|libgbm|libGL|libEGL|libX11|libX11-xcb|libxcb|libfontconfig|libfreetype|libgpg-error|libwayland-client|libpipewire-0\.3'
declare -A seen
absent=()
follow() { # follow FILE...: what these need, and what that needs in turn
	local name file
	for name in $(readelf -d "$@" | sed -n 's/.*(NEEDED).*\[\(.*\)\]$/\1/p' | sort -u); do
		if [ -n "${seen[$name]:-}" ]; then continue; fi
		seen[$name]=1
		file="$(find "$APPDIR" -name "$name" -print -quit)"
		if [ -n "$file" ]; then follow "$file"; elif ! [[ $name =~ ^($everywhere)\.so ]]; then absent+=("$name"); fi
	done
}
follow "${parts[@]}"
if ((${#absent[@]})); then echo "Needed by the media parts, but not in the file: ${absent[*]}"; wrong=1; fi
cd "$APPDIR/usr" # the engine looks for its own helpers from here
status=0
timeout 180 xvfb-run -a dbus-run-session -- env LD_LIBRARY_PATH="$APPDIR/usr/lib" ENGINE="$APPDIR/usr/lib" SAID="$work/said" \
	python3 "$here/window.py" "$work/video.webm" || status=$?
# What the engine wrote, only when it helps: every line once, the most frequent first.
if [ "$status" != 0 ]; then sort "$work/said" | uniq -c | sort -rn | head -n 20 | cut -c1-240; fi
exit "$((status || wrong))"
