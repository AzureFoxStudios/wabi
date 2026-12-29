extends SceneTree

func _initialize() -> void:
	check.call_deferred()

func check() -> void:
	var scene = load("res://Lift.glb").instantiate()
	root.add_child(scene)
	var lift = scene.find_child("Lift", true, false)
	var player = scene.find_children("*", "AnimationPlayer", true, false)[0]
	var size = lift.global_transform.basis.get_scale() * lift.get_aabb().size
	var mat = lift.get_active_material(0)
	var tex = mat.albedo_texture
	var clips = player.get_animation_list()
	print("Size ", size, " material ", mat.resource_name, " texture ", tex.get_size(), " metallic ", mat.metallic, " roughness ", mat.roughness, " clips ", clips)
	var clip = clips[0]
	player.play(clip)
	player.advance(0)
	var start = lift.global_position
	player.advance(0.5)
	var movement = lift.global_position - start
	var duration = player.get_animation(clip).length
	player.advance(0.5)
	var finish = lift.global_position - start
	print("Final displacement ", finish, " triangles ", lift.mesh.get_faces().size() / 3)
	if clip != "Rise" or lift.mesh.get_faces().size() != 36 or not finish.is_equal_approx(Vector3.UP):
		quit(1)
		return
	print("Seconds ", duration, " midpoint displacement ", movement)
	if not size.is_equal_approx(Vector3(2, 0.5, 1)) or tex.get_size() != Vector2(2, 2) or not is_equal_approx(mat.metallic, 0.25) or not is_equal_approx(mat.roughness, 0.625):
		quit(1)
		return
	if clips.size() != 1 or not is_equal_approx(duration, 1.0) or not movement.is_equal_approx(Vector3(0, 0.5, 0)):
		quit(1)
		return
	print("LIFT_IMPORT_OK")
	quit()
