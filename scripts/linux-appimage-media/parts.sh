#!/usr/bin/env bash
# The media parts (GStreamer plugins) that the Linux AppImage takes along. It brings its own web engine, and that
# one cannot load the parts of the computer it runs on: what is not packed is not there, no microphone, no sound
# and no video. Only what calls, sounds and videos need, and nothing that stands under the GPL (x265, faad, libav).
#
#   parts.sh FOLDER [WHERE THEY ARE]     copies them into FOLDER; the bundler takes that one (GSTREAMER_PLUGINS_DIR)
#   parts.sh --packages                  the Ubuntu packages that hold them
#   parts.sh --names                     every part that may be in the file, for smoke.sh
set -euo pipefail
if [ "${1:-}" = --packages ]; then
	echo gstreamer1.0-{plugins-base,plugins-good,plugins-bad,pulseaudio,pipewire,alsa,gl}
	exit
fi

# Without one of these the build stops.
needed=(
	coreelements typefindfunctions playback app volume           # the engine itself
	audioconvert audioresample audiomixer autodetect pulseaudio  # microphone and loudspeaker
	pipewire video4linux2 jpeg                                   # camera and screen; many cameras send JPEG
	videorate opengl vpx videoparsersbad                         # pictures
	ogg opus vorbis matroska isomp4 wavparse audioparsers mpg123 # sounds and videos in a chat
	gio                                                          # a sound that is read in one go (stickers)
)
# Taken along where the system has them. openh264 shows videos from phones; it is Ubuntu's own build of Cisco's source.
welcome=(alsa audiofx audiorate audiotestsrc codecalpha flac id3demux interleave level openh264 theora videotestsrc)
if [ "${1:-}" = --names ]; then printf '%s\n' "${needed[@]}" "${welcome[@]}" videoconvertscale videoconvert videoscale; exit; fi

folder="${1:?Usage: parts.sh FOLDER [WHERE THEY ARE]}"
from="${2:-/usr/lib/$(uname -m)-linux-gnu/gstreamer-1.0}"
# One part from GStreamer 1.22 on, two before.
if [ -f "$from/libgstvideoconvertscale.so" ]; then needed+=(videoconvertscale); else needed+=(videoconvert videoscale); fi

mkdir -p "$folder"
if [ "$folder" -ef "$from" ]; then echo "$folder is where the parts come from: name another folder" >&2; exit 64; fi
rm -f "$folder"/libgst*.so # from an earlier build
missing=()
for part in "${needed[@]}"; do cp "$from/libgst$part.so" "$folder/" 2>/dev/null || missing+=("$part"); done
for part in "${welcome[@]}"; do cp "$from/libgst$part.so" "$folder/" 2>/dev/null || true; done
if ((${#missing[@]})); then echo "Not in $from: ${missing[*]}" >&2; exit 1; fi
echo "$(find "$folder" -name '*.so' | wc -l) media parts for the AppImage in $folder"
