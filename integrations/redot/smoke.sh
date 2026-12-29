#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
export HOME="$root/home" XDG_DATA_HOME="$root/data" XDG_CONFIG_HOME="$root/config" XDG_CACHE_HOME="$root/cache"
mkdir -p "$HOME" "$root/game/scenes"
cp -R addons "$root/game/"
cd "$root/game"
cat > project.godot <<'CFG'
config_version=5
[application]
config/name="Wabi smoke"
run/main_scene="res://scenes/Main.tscn"
[editor]
run/main_run_args="--headless"
[editor_plugins]
enabled=PackedStringArray("res://addons/wabi_jam/plugin.cfg")
CFG
printf '[gd_scene format=3]\n[node name="Main" type="Node2D"]\n' > scenes/Main.tscn
ln -s scenes alias
# Exercise the same buttons in a disposable copy. No test hooks in the plugin.
cat >> addons/wabi_jam/dock.gd <<'GD'

func _ready() -> void:
	_smoke.call_deferred()

func _smoke() -> void:
	await get_tree().create_timer(1.0).timeout
	project.text = "https://example.invalid/?wabiNav=channel&channelId=ch_1"
	dock.get_child(2).pressed.emit()
	var prefix := "https://example.invalid/?wabiNav=lore_file&channelId=ch_1&path="
	reference.text = prefix + "scenes%2FMain.tscn"
	assert(Link.scene(scope, reference.text) == "res://scenes/Main.tscn")
	assert(Link.scene(scope, reference.text.replace("ch_1", "ch_2")) == "")
	assert(Link.scene(scope, reference.text.replace("example.invalid", "other.invalid")) == "")
	for bad in ["alias/Main.tscn", "scenes/../scenes/Main.tscn", "%2e%2e/Main.tscn", "res://Main.tscn", "project.godot", "missing.tscn"]:
		assert(Link.scene(scope, prefix + bad) == "")
	dock.get_child(4).pressed.emit()
	await get_tree().create_timer(1.0).timeout
	assert(_current() == "res://scenes/Main.tscn")
	notes.text = "Fixture reproduction"
	EditorInterface.get_selection().clear()
	EditorInterface.get_selection().add_node(EditorInterface.get_edited_scene_root())
	_annotate()
	assert(notes.text.contains("res://scenes/Main.tscn"))
	assert(_report().contains("Fixture reproduction"))
	print("WABI_SCENE_OK")
	ProjectSettings.set_setting("editor/run/main_run_args", "--headless")
	EditorInterface.get_editor_settings().set_project_metadata("editor", "main_run_args", "--headless")
	dock.get_child(5).get_child(0).pressed.emit()
	await get_tree().create_timer(1.0).timeout
	assert(EditorInterface.is_playing_scene())
	dock.get_child(5).get_child(1).pressed.emit()
	await get_tree().create_timer(0.5).timeout
	assert(not EditorInterface.is_playing_scene())
	print("WABI_PLAY_OK")
	var tree := get_tree()
	tree.create_timer(0.5).timeout.connect(tree.quit)
	EditorInterface.set_plugin_enabled("wabi_jam", false)
GD
timeout 300 "${REDOT:-redot}" --headless --editor --path . --quit-after 800 >"$root/log" 2>&1 || { cat "$root/log"; exit 1; }
cat "$root/log"
grep -q WABI_SCENE_OK "$root/log"
grep -q WABI_PLAY_OK "$root/log"
! grep -q 'SCRIPT ERROR' "$root/log"
