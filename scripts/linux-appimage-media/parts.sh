#!/usr/bin/env bash
# The media parts (GStreamer plugins) that the Linux AppImage takes along. It brings its own web engine, and that
# one cannot load the parts of the computer it runs on: what is not packed is not there, no microphone, no sound
# and no video. Only what calls, sounds and videos need, and nothing that stands under the GPL (x265, faad).
#
#   parts.sh FOLDER [WHERE THEY ARE]     copies them into FOLDER; the bundler takes that one (GSTREAMER_PLUGINS_DIR)
set -euo pipefail
folder="${1:?Usage: parts.sh FOLDER [WHERE THEY ARE]}"
from="${2:-/usr/lib/$(uname -m)-linux-gnu/gstreamer-1.0}"

# Without one of these the build stops.
needed=(
	coreelements typefindfunctions playback app volume           # the engine itself
	audioconvert audioresample audiomixer autodetect pulseaudio  # microphone and loudspeaker
	pipewire video4linux2                                        # camera and screen
	videoconvert videoscale videorate opengl vpx videoparsersbad # pictures
	ogg opus vorbis matroska isomp4 wavparse audioparsers mpg123 # sounds and videos in a chat
)
# Taken along where the system has them.
welcome=(alsa audiofx audiorate audiotestsrc codecalpha flac id3demux interleave level openh264 theora videotestsrc)

mkdir -p "$folder"
missing=()
for part in "${needed[@]}"; do cp "$from/libgst$part.so" "$folder/" 2>/dev/null || missing+=("$part"); done
for part in "${welcome[@]}"; do cp "$from/libgst$part.so" "$folder/" 2>/dev/null || true; done
if ((${#missing[@]})); then echo "Not in $from: ${missing[*]}" >&2; exit 1; fi
echo "$(find "$folder" -name '*.so' | wc -l) media parts for the AppImage in $folder"
