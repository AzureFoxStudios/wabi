# Shaders that people post

A posted `.glsl`, `.frag`, `.fs`, `.gdshader` or `.tres` plays in the chat and in the gallery, after one press, with a slider for what its maker left open. It can lie flat, or on a ball, a plane, a cube or a model of the same message or room. One that was made as a graph shows its graph too. This page says how it is built and what it holds to. The code is in `frontend/src/lib/shaders/` and `frontend/src/lib/components/shaders/`.

## What it holds to

- **Nothing plays by itself.** One press starts it. A link to a work, the arrows in the viewer and a page that opens again don't count as one.
- **A stranger's program can hang a graphics card.** So it starts 96 pixels wide and waits for the card after every frame; the next size comes once frames come back fast. It gives up when a single frame does not come back for 8 seconds, when the smallest size stays slow for 5 and the shader is the reason, when making the program takes 12, or when the graphics card goes away over it. It then says so and never tries again by itself; the file stays marked until the page is opened again.
- **A busy computer is not the shader's doing.** What a frame takes includes putting the page on the screen: on two busy cores without a graphics card a plain gradient took as long as the fire (122 ms, and 4 ms for an order with nothing in it). So while frames are slow, the same frame is drawn twice more every 1.5 seconds into a buffer that nobody sees, and the faster of the two decides over the size and over giving up. When the page itself was held up while it waited for such a frame, that one is left out, three times at most. Why one was let go stands in the browser's console. Where frames take longer than 260 ms for other reasons, it pauses as long after each of them.
- **A card that goes away is not the shader's doing either,** unless it was busy with a frame or with making the program for more than a second, or the frames before were too slow. A computer that slept, a new driver or a page with too many 3D views take it away too. Then the shader starts again by itself, with the sliders as they were: once somebody can see it, if no other one plays by then, and not twice in a minute. After that it says that the card dropped it.
- **Sixty frames a second, or thirty, and not both.** It goes by the middle one of the last six frames, up below 9 ms and down from 13 ms. By the slowest of them a plain gradient on an RTX 3070 changed its pace all the time.
- **A frame of more than two seconds at 96 pixels, and the same one aside,** are enough to let go, without the five seconds that others get.
- **One at a time.** Starting one stops the other, gives its graphics context back and keeps its last frame as a plain picture. Out of sight or in a hidden tab it rests.
- **Only the graphics program runs.** A file is read as text, never as JavaScript, and nothing it names is fetched. Pictures come from the same message, or are drawn in the app (`ownPictures.ts`). Models come from the same message, room or gallery, and one is fetched only when somebody picks it. Covered and encrypted ones are not even named in the list.
- **Turning a slider is only for oneself.** Nothing is saved or sent.
- **Less motion** (the system's setting or Wabi's own): a still picture first, the next press moves it.
- **Nothing of it in the first load.** `shaderFile.ts` knows the endings; the card loads with the first message that has one, and reading and drawing with the press. `check-first-visit.mjs` fails otherwise.

## From a file to a picture

1. `tokens.ts` cuts the text into words, signs and notes, and into the parts that it declares.
2. `readGodot.ts` or `readGlsl.ts` makes two programs in the browser's language (GLSL ES 3.00) and a list of what can be turned. Every line stays the line it was, so the browser's complaint about line 57 of the program can be told as line 7 of the file (`troubleFrom` in `plan.ts`).
3. `shaderPlayer.ts` draws it, flat or on a thing (`thingStage.ts`). Neither knows anything of Svelte. Our things are in `things.ts`; `modelThing.ts` makes one shape of a `.glb`, `.gltf`, `.obj` or `.stl`, and only for that the 3D engine is loaded.
4. `ShaderView.svelte` is the card: picture, sliders, "Back to the start", "Copy the values", the file's text.

| Written as | What is understood |
|---|---|
| Godot, `shader_type canvas_item` | `vertex()` and `fragment()` with their built-in names, `varying`, `uniform` with hints, `hint_screen_texture`, also names from Godot 3. `light()` is left out, and the card says so |
| Godot, `shader_type spatial` | `vertex()`, `fragment()` and `light()` with their built-in names and matrices, `ALBEDO`, `EMISSION`, `ROUGHNESS`, `METALLIC`, `SPECULAR`, `RIM`, `BACKLIGHT`, `AO`, `NORMAL_MAP`, `ALPHA` and its scissor, the `render_mode`s for blending, culling and light |
| `mainImage(out vec4, in vec2)` | `iTime`, `iResolution`, `iMouse`, `iFrame`, `iDate`, `iChannel0` to `3` |
| A plain `main()` | `gl_FragColor` or an `out vec4`; `u_time`, `u_resolution`, `u_mouse` and their spellings; the names of [pointer effects](local-visual-effects.md) |
| A JSON header (ISF) | Its `INPUTS` become the sliders. Files that draw in several rounds or bring pictures along are turned down with a reason |

Without a range in the file a slider goes from 0 to 1, or to twice where it starts.

## On a thing

A file made for a flat screen is painted into a picture first, and the thing wears that picture. A `spatial` file draws the thing itself, with what Godot has there: the near end of the depth is 1, the screen begins at the top, colours are worked out as light (`godotSolid.ts`).

It comes close to Godot and is not the same. One sun and a plain sky light it. There are no shadows and nothing around it to mirror. Behind it lies nothing, so what a shader does where it meets other things (`hint_depth_texture`) does not show, and the card says so; `hint_screen_texture` shows a little picture of ours. `CLEARCOAT`, `ANISOTROPY`, `SSS_…`, `hint_normal_roughness_texture` and stencils are read and do nothing. A model gives its shape and the colours of its corners; its own pictures stay behind, and it stands still. Its second set of places on a picture is there as `UV2`; the ball, the plane and the cube have none, so it is 0 on them, as in Godot. Nothing has bones here (`BONE_INDICES`, `BONE_WEIGHTS` are 0), and there is one eye only (`IS_MULTIVIEW` is false).

The list of models holds only what is on this server and not covered. A model that gets covered while a shader lies on it is taken off again.

## A graph

Godot saves a visual shader as text, `.tres`: every box with its place, every wire, every slider with its range. Older ones saved the finished code along, and then that is played. Godot 4.8 does not, so Wabi writes it (`graph/`):

1. `readTres.ts` reads the file. It knows nothing of shaders.
2. `nodes.ts` is the list of boxes: what each is called, its ports, and the line of Godot's shader language it stands for.
3. `readGraph.ts` follows the wires and writes a `.gdshader` text, which then goes the same way as any other. Each line remembers its box, so a mistake is told by the name of the box.
4. `drawn.ts` paints the runs of colours and the curves that the file brings along, and `place.ts` says where the boxes and wires lie. `GraphView.svelte` shows them: drag to move about, the wheel or two fingers to come closer. Nothing can be rewired.

Also a material (`ShaderMaterial`) with a graph or a shader text inside plays, with the values it was saved with. Any other `.tres` says that there is no shader in it.

Each box was held against Godot 4.8 itself: the same graph, Godot's code and ours, compared by what they come to. A box that Wabi doesn't know stays in the graph with a dashed edge, and the card names it instead of playing. Particles, sky and fog graphs show and do not play. Pictures that a graph names lie in somebody's project, not in the file: one of the same message with that name takes the place.

## Not there yet

Drawing in several rounds, `#include`, sound as an input. Graphs of other programs (`.shadergraph`, `.mtlx`), and Godot graphs saved as `.res`, which is no text.

## Checks

- `bun test src/lib/shaders`: sliders, line numbers, odd files.
- `node scripts/shader-files-browser-smoke.mjs`: about forty files in the ways people write them, drawn by a real browser, each with what it has to paint or which line has to be named. A kind of file that fails for somebody gets its line there first.
- `node scripts/shader-things-browser-smoke.mjs`: what `spatial` files can ask for, each with what it has to paint. With `--texts` it prints them, to ask Godot itself whether it takes them.
- `node scripts/shaders-browser-smoke.mjs`: the whole way through the app, with two shaders that are heavy on purpose. A machine without a graphics card can need seconds for one picture, so the checks set `__wabiShaderPatience` and only those two run against the real limits; the steps about growing and about a busy computer say themselves how long a frame takes. `node scripts/shaders-on-things-browser-smoke.mjs` does the same for things and models.
- `node scripts/shader-graph-browser-smoke.mjs`: graphs, from the post to a slider in its box, one with a box nobody knows, and on a phone.
- Our own examples are in `frontend/scripts/fixtures/shaders/`.
