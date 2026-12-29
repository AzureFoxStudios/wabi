"""Original lift calibration prop. Run only in Blender's disposable factory scene."""
import sys
import bpy

if bpy.app.version != (4, 3, 2):
    raise RuntimeError("Expected Blender 4.3.2")
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.fps = 24
scene.frame_start, scene.frame_end = 0, 24
bpy.ops.mesh.primitive_cube_add(size=1)
lift = bpy.context.object
lift.name = "Lift"
lift.dimensions = (2, 1, 0.5)
bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
mat = bpy.data.materials.new("Signal")
mat.use_nodes = True
shader = mat.node_tree.nodes["Principled BSDF"]
shader.inputs["Metallic"].default_value = 0.25
shader.inputs["Roughness"].default_value = 0.625
image = bpy.data.images.new("Tiles", width=2, height=2)
image.pixels[:] = ([1, 0, 0, 1] + [0, 0, 1, 1] * 2 + [1, 0, 0, 1])
image.pack()
tiles = mat.node_tree.nodes.new("ShaderNodeTexImage")
tiles.image = image
tiles.interpolation = "Closest"
mat.node_tree.links.new(tiles.outputs["Color"], shader.inputs["Base Color"])
lift.data.materials.append(mat)
for frame, height in [(0, 0), (24, 1)]:
    lift.location.z = height
    lift.keyframe_insert(data_path="location", frame=frame)
lift.animation_data.action.name = "Rise"
for curve in lift.animation_data.action.fcurves:
    for point in curve.keyframe_points:
        point.interpolation = "LINEAR"
scene.frame_set(0)
bpy.ops.export_scene.gltf(filepath=sys.argv[-1], export_format="GLB", export_animations=True)
