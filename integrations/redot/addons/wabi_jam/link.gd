@tool
extends RefCounted

# Accept only Wabi's HTTPS channel and file deep links. Never fetch a link.
static func parse(url: String) -> Dictionary:
	if url.length() > 4096 or not url.begins_with("https://"):
		return {}
	var parts := url.trim_prefix("https://").split("/?", true, 1)
	if parts.size() != 2 or parts[0].is_empty():
		return {}
	var allowed := RegEx.new()
	allowed.compile("^[A-Za-z0-9.-]+(:[0-9]{1,5})?$")
	if not allowed.search(parts[0]):
		return {}
	var fields := {}
	for pair in parts[1].split("&"):
		var kv := pair.split("=", true, 1)
		if kv.size() != 2 or fields.has(kv[0]) or kv[0] not in ["wabiNav", "channelId", "path", "lines"]:
			return {}
		fields[kv[0]] = kv[1].replace("+", " ").uri_decode()
	allowed.compile("^[a-zA-Z0-9_-]{1,128}$")
	if not allowed.search(fields.get("channelId", "")):
		return {}
	fields.origin = "https://" + parts[0]
	return fields

static func scene(scope: Dictionary, url: String) -> String:
	var link := parse(url)
	if scope.get("wabiNav") != "channel" or link.get("wabiNav") != "lore_file":
		return ""
	if scope.origin != link.origin or scope.channelId != link.channelId:
		return ""
	var path: String = link.get("path", "")
	if not path.ends_with(".tscn") or path.contains(":") or path.contains("\\"):
		return ""
	var dir := DirAccess.open("res://")
	for part in path.split("/"):
		if part.is_empty() or part.begins_with(".") or not part.is_valid_filename() or dir == null or dir.is_link(part):
			return ""
		if part.ends_with(" ") or part.ends_with("."):
			return ""
		dir = DirAccess.open(dir.get_current_dir().path_join(part)) if dir.dir_exists(part) else null
	var local := "res://" + path
	return local if FileAccess.file_exists(local) else ""
