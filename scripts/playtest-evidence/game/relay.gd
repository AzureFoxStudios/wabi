extends Sprite2D

# A deterministic runner with a lost pickup and a one-tick rendering dropout.
# The only pixels exported come from the same surface used for this sprite.
var surface := Image.create(64, 36, false, Image.FORMAT_RGB8)
var tick := 0
var score := 0

func _ready() -> void:
	texture = ImageTexture.create_from_image(surface)

func _physics_process(_delta: float) -> void:
	var x := 4 + tick
	var pickup := tick == 18
	if pickup:
		score += 0 # Deliberately broken.
	var hidden := tick == 30
	surface.fill(Color("#122140"))
	surface.fill_rect(Rect2i(0, 27, 64, 2), Color("#647599"))
	if tick < 18:
		surface.fill_rect(Rect2i(23, 20, 2, 2), Color.YELLOW)
	if not hidden:
		surface.fill_rect(Rect2i(x, 22, 5, 5), Color.CYAN)
	texture.update(surface)
	# Fixed 60 Hz simulation. A pickup triggers a sample between periodic frames.
	if tick % 15 == 0 or pickup:
		print("RELAY ", JSON.stringify({
			"tick": tick, "score": score, "pickup": pickup, "x": x,
			"warning": "pickup_without_point" if pickup and score == 0 else "",
			"pixels": Marshalls.raw_to_base64(surface.get_data())
		}))
	if tick == 45:
		get_tree().quit()
	tick += 1
