#!/usr/bin/env bash
set -euo pipefail
: "${REDOT:?Specify the absolute path to Redot 26.3 stable}"
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export HOME="$work/home" XDG_DATA_HOME="$work/data" XDG_CONFIG_HOME="$work/config" XDG_CACHE_HOME="$work/cache"
mkdir -p "$HOME" "$work/game"
version=$("$REDOT" --version)
echo "$version"
[[ "$version" == 26.3.stable.official.85e520394 ]]
printf 'config_version=5\n[application]\nconfig/name="Lift check"\n' > "$work/game/project.godot"
blender --background --factory-startup --disable-autoexec --python-exit-code 1 --python "$here/make.py" -- "$work/game/Lift.glb"
sha256sum "$work/game/Lift.glb"
if [[ $# == 1 ]]; then
  (set -C; cat "$work/game/Lift.glb" > "$1")
fi
cp "$here/verify.gd" "$work/game/"
timeout 240 "$REDOT" --headless --path "$work/game" --import
timeout 45 "$REDOT" --headless --path "$work/game" --script res://verify.gd --quit-after 120 | tee "$work/result"
grep -Fxq LIFT_IMPORT_OK "$work/result"
