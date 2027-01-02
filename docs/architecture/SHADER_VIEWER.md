# Shaders that people post

A posted `.glsl`, `.frag`, `.fs` or `.gdshader` plays in the chat and in the gallery, after one press, with a slider for what its maker left open. This page says how it is built and what it holds to. The code is in `frontend/src/lib/shaders/` and `frontend/src/lib/components/shaders/`.

## What it holds to

- **Nothing plays by itself.** One press starts it. A link to a work, the arrows in the viewer and a page that opens again don't count as one.
- **A stranger's program can hang a graphics card.** So it starts 96 pixels wide and waits for the card after every frame; the next size comes once frames come back fast. It gives up when a single frame does not come back for 3 seconds, when the smallest size stays slow for 5, when making the program takes 12, or when the browser takes the drawing away. It then says so and never tries again by itself; the file stays marked until the page is opened again.
- **One at a time.** Starting one stops the other, gives its graphics context back and keeps its last frame as a plain picture. Out of sight or in a hidden tab it rests.
- **Only the graphics program runs.** A file is read as text, never as JavaScript, and nothing it names is fetched. Pictures come from the same message, or are drawn in the app (`ownPictures.ts`).
- **Turning a slider is only for oneself.** Nothing is saved or sent.
- **Less motion** (the system's setting or Wabi's own): a still picture first, the next press moves it.
- **Nothing of it in the first load.** `shaderFile.ts` knows the endings; the card loads with the first message that has one, and reading and drawing with the press. `check-first-visit.mjs` fails otherwise.

## From a file to a picture

1. `tokens.ts` cuts the text into words, signs and notes, and into the parts that it declares.
2. `readGodot.ts` or `readGlsl.ts` makes two programs in the browser's language (GLSL ES 3.00) and a list of what can be turned. Every line stays the line it was, so the browser's complaint about line 57 of the program can be told as line 7 of the file (`troubleFrom` in `plan.ts`).
3. `shaderPlayer.ts` draws it. It knows nothing of Svelte.
4. `ShaderView.svelte` is the card: picture, sliders, "Back to the start", "Copy the values", the file's text.

| Written as | What is understood |
|---|---|
| Godot, `shader_type canvas_item` | `vertex()` and `fragment()` with their built-in names, `varying`, `uniform` with hints, `hint_screen_texture`, also names from Godot 3. `light()` is left out, and the card says so |
| `mainImage(out vec4, in vec2)` | `iTime`, `iResolution`, `iMouse`, `iFrame`, `iDate`, `iChannel0` to `3` |
| A plain `main()` | `gl_FragColor` or an `out vec4`; `u_time`, `u_resolution`, `u_mouse` and their spellings; the names of [pointer effects](local-visual-effects.md) |
| A JSON header (ISF) | Its `INPUTS` become the sliders. Files that draw in several rounds or bring pictures along are turned down with a reason |

Without a range in the file a slider goes from 0 to 1, or to twice where it starts.

## Not there yet

Shaders for 3D things (`shader_type spatial`), Godot's visual shader graph, drawing in several rounds, `#include`, sound as an input.

## Checks

- `bun test src/lib/shaders`: sliders, line numbers, odd files.
- `node scripts/shader-files-browser-smoke.mjs`: about forty files in the ways people write them, drawn by a real browser, each with what it has to paint or which line has to be named. A kind of file that fails for somebody gets its line there first.
- `node scripts/shaders-browser-smoke.mjs`: the whole way through the app, with two shaders that are heavy on purpose.
- Our own examples are in `frontend/scripts/fixtures/shaders/`.
