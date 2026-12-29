@tool
extends EditorPlugin

const Link = preload("link.gd")
var dock: VBoxContainer
var scope := {}
var project: LineEdit
var reference: LineEdit
var notes: TextEdit
var events: TextEdit
var capture := ""
var selected_scene := ""

func _enter_tree() -> void:
	dock = VBoxContainer.new()
	dock.name = "Wabi Jam"
	dock.custom_minimum_size.x = 260
	var root := Label.new()
	root.text = ProjectSettings.globalize_path("res://")
	root.clip_text = true
	root.tooltip_text = root.text
	dock.add_child(root)
	project = _field("Wabi HTTPS channel link")
	_button("Link this folder for this session", _link)
	reference = _field("Lore .tscn link from a card")
	_button("Open linked scene", _open)
	var row := HBoxContainer.new()
	dock.add_child(row)
	_button("Play current", _play, row)
	_button("Stop", _stop, row)
	_button("Capture 2D viewport locally", _capture)
	notes = TextEdit.new()
	notes.placeholder_text = "Reproduction steps, expected result, actual result and relevant output"
	notes.custom_minimum_size.y = 112
	notes.wrap_mode = TextEdit.LINE_WRAPPING_BOUNDARY
	dock.add_child(notes)
	events = TextEdit.new()
	events.editable = false
	events.custom_minimum_size.y = 96
	events.wrap_mode = TextEdit.LINE_WRAPPING_BOUNDARY
	dock.add_child(events)
	_button("Note selected node", _annotate)
	_button("Copy report for review", _copy)
	add_control_to_dock(DOCK_SLOT_RIGHT_BL, dock)
	_log("Local only. Link a trusted checkout first.")

func _exit_tree() -> void:
	remove_control_from_docks(dock)
	dock.free()

func _field(hint: String) -> LineEdit:
	var field := LineEdit.new()
	field.placeholder_text = hint
	dock.add_child(field)
	return field

func _button(title: String, action: Callable, parent: Control = null) -> void:
	var button := Button.new()
	button.text = title
	button.pressed.connect(action)
	(parent if parent else dock).add_child(button)

func _log(message: String) -> void:
	events.text = (events.text + Time.get_time_string_from_system() + " " + message + "\n").right(4096)
	events.scroll_vertical = events.get_line_count()

func _link() -> void:
	var value := Link.parse(project.text.strip_edges())
	if value.get("wabiNav") != "channel" or value.has("path"):
		_log("Use an HTTPS Wabi channel link.")
		return
	scope = value
	project.editable = false
	_log("Linked " + scope.origin + " / " + scope.channelId)

func _open() -> void:
	var path := Link.scene(scope, reference.text.strip_edges())
	if path.is_empty():
		_log("Check the channel and local .tscn path.")
		return
	if EditorInterface.is_playing_scene():
		_log("Stop play before switching scenes.")
		return
	EditorInterface.open_scene_from_path(path)
	_log("Requested " + path)

func _current() -> String:
	var root := EditorInterface.get_edited_scene_root()
	if root == null or scope.is_empty():
		return ""
	return root.scene_file_path

func _play() -> void:
	var path := _current()
	if path.is_empty() or EditorInterface.is_playing_scene():
		_log("Link, open a saved scene and stop existing play first.")
		return
	EditorInterface.play_current_scene()
	_log("Play requested for " + path)

func _stop() -> void:
	if EditorInterface.is_playing_scene():
		EditorInterface.stop_playing_scene()
		_log("Stop requested.")

func _capture() -> void:
	var path := _current()
	if path.is_empty() or DisplayServer.get_name() == "headless":
		_log("Capture requires an open scene and a visible 2D viewport.")
		return
	var image := EditorInterface.get_editor_viewport_2d().get_texture().get_image()
	var file := "user://wabi-%s.png" % Time.get_ticks_usec()
	if image == null or image.is_empty() or FileAccess.file_exists(file) or image.save_png(file) != OK:
		_log("Could not save capture.")
		return
	capture = file
	selected_scene = path
	_log("Saved " + file)

func _annotate() -> void:
	var selected := EditorInterface.get_selection().get_selected_nodes()
	var path := _current()
	if path.is_empty() or selected.size() != 1:
		_log("Select one node in a linked scene.")
		return
	var root := EditorInterface.get_edited_scene_root()
	if selected[0] != root and not root.is_ancestor_of(selected[0]):
		_log("Select a node in the current scene.")
		return
	notes.text += "\n" + path + " • " + str(root.get_path_to(selected[0])) + " — "
	notes.grab_focus()
	notes.set_caret_line(notes.get_line_count() - 1)
	notes.set_caret_column(notes.get_line(notes.get_caret_line()).length())

func _report() -> String:
	var path := _current()
	if path.is_empty():
		return ""
	var url: String = scope.origin + "/?wabiNav=lore_file&channelId=" + scope.channelId + "&path=" + path.trim_prefix("res://").uri_encode()
	var attachment := capture if selected_scene == path else ""
	return "%s\n%s / %s\n%s\n%s\n%s" % [url, OS.get_name(), Engine.get_version_info().string, notes.text, events.text, attachment]

func _copy() -> void:
	var report := _report()
	if report.is_empty():
		_log("Link and open a saved scene first.")
		return
	DisplayServer.clipboard_set(report)
	_log("Copied text only. Review before sharing.")
