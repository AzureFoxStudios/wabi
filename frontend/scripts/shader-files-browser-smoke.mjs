// Shader files in the ways people write them, each made into a program and drawn by a real browser:
// what it paints, which sliders it gets, and for the ones that can't be played which line is named.
// Run from frontend: node scripts/shader-files-browser-smoke.mjs (no server and no build needed)
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const bundle = await build({
	stdin: { contents: `export { readWork, ShaderPlayer } from './play';`, resolveDir: here('../src/lib/shaders'), loader: 'ts' },
	bundle: true, format: 'iife', globalName: 'shaders', write: false, target: 'es2022',
	// The files are here already: nothing is fetched.
	plugins: [{ name: 'no-fetching', setup: ({ onResolve, onLoad }) => {
		onResolve({ filter: /^\$lib\// }, ({ path }) => ({ path, namespace: 'none' }));
		onLoad({ filter: /.*/, namespace: 'none' }, () => ({ contents: 'module.exports = {}' }));
	} }]
});
const browser = await chromium.launch({ headless: true, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage();
await page.setContent('<body></body>');
// Without a graphics card, beside other work, one picture can need seconds.
await page.evaluate(() => { globalThis.__wabiShaderPatience = 30; });
await page.addScriptTag({ content: bundle.outputFiles[0].text });

/** Plays one and says what it painted at a few places, from the top left, or why it did not play. */
const run = (text, name, turn = {}) => page.evaluate(async ({ text, name, turn }) => {
	const { reading: read } = await shaders.readWork(text, name);
	if (read.trouble) return { trouble: read.trouble };
	const canvas = document.body.appendChild(document.createElement('canvas'));
	try {
		return await new Promise((done) => {
			const knobs = read.plan.knobs.map((knob) => knob.name);
			const player = new shaders.ShaderPlayer(canvas, read.plan, {
				room: () => 96, most: 96, frames: 30,
				ontrouble: (trouble) => done({ trouble, late: true }),
				onshown: () => setTimeout(() => player.stop(), 0),
				onstopped: (still) => {
					const { width, height } = still, pen = still.getContext('2d');
					done({ knobs, colors: new Set(new Uint32Array(pen.getImageData(0, 0, width, height).data.buffer)).size, at: Object.fromEntries([['topLeft', 0.02, 0.02], ['top', 0.5, 0.02], ['left', 0.02, 0.5], ['middle', 0.5, 0.5], ['right', 0.98, 0.5], ['bottomRight', 0.98, 0.98], ['low', 0.3, 0.85]]
						.map(([place, x, y]) => [place, [...pen.getImageData(Math.floor(x * width), Math.floor(y * height), 1, 1).data]])) });
				}
			});
			player.set(turn);
			void player.begin(false);
		});
	} finally { canvas.remove(); }
}, { text, name, turn });

const near = (is, wanted, words) => assert.ok(is && wanted.every((one, at) => one === null || Math.abs(is[at] - one) <= 14), `${words}: ${is}, not ${wanted}`);
const GREEN = [0, 255, 0, 255];
const canvasItem = (body) => `shader_type canvas_item;\n${body}`;

/** A graph with a run of colours from green to blue, looked up at a place that is written in the box. */
const colorsAt = (place) => `[gd_resource type="VisualShader" format=3]
[sub_resource type="Gradient" id="g"]
offsets = PackedFloat32Array(0, 1)
colors = PackedColorArray(0, 1, 0, 1, 0, 0, 1, 1)
[sub_resource type="GradientTexture1D" id="t"]
gradient = SubResource("g")
[sub_resource type="VisualShaderNodeTexture" id="n2"]
texture = SubResource("t")
default_input_values = [0, Vector2(${place}, 0)]
[resource]
mode = 1
nodes/fragment/2/node = SubResource("n2")
nodes/fragment/2/position = Vector2(-300, 0)
nodes/fragment/connections = PackedInt32Array(2, 0, 0, 0)`;

/** [what it is, file name, text, what it paints, its sliders] */
const PLAYS = [
	['the colours that a graph brings along', 'g.tres', colorsAt(0.5), { middle: [0, 128, 128, 255] }],
	['they end at the edge and do not start over', 'g.tres', colorsAt(1.02), { middle: [0, 0, 255, 255] }],
	['the corner of Godot is at the top left', 'uv.gdshader', canvasItem('void fragment() { COLOR = vec4(UV, 0.0, 1.0); }'), { topLeft: [5, 5, 0, 255], bottomRight: [250, 250, 0], right: [250, 128] }],
	['its screen begins there too', 's.gdshader', canvasItem('void fragment() { COLOR = vec4(SCREEN_UV, UV.y, 1.0); }'), { topLeft: [5, 5, 5], bottomRight: [250, 250, 250] }],
	['a picture stands upright', 'p.gdshader', canvasItem('void fragment() { COLOR = texture(TEXTURE, UV); }'), { topLeft: [null, null, null, 0], low: [35, 98, 111], middle: [216, 86, 63] }],
	['the colour of the picture is there without asking', 'c.gdshader', canvasItem('void fragment() { COLOR.rgb = COLOR.rgb * 0.0 + vec3(0.0, 1.0, 0.0); }'), { topLeft: [null, null, null, 0], middle: GREEN }],
	['a light() is left out', 'l.gdshader', canvasItem('void fragment() { COLOR = vec4(0.0, 1.0, 0.0, 1.0); }\nvoid light() { LIGHT = vec4(NORMAL, LIGHT_ENERGY); }'), { middle: GREEN }],
	['an older Godot file', 'old.gdshader', canvasItem('uniform vec4 tint : hint_color = vec4(0.0, 1.0, 0.0, 1.0);\nuniform float a : hint_range(0, 1) = 1;\nuniform sampler2D mask : hint_black;\nvoid fragment() { COLOR = tint * a + texture(mask, UV) * 0.0 + textureLod(SCREEN_TEXTURE, SCREEN_UV, 1.0) * 0.0; COLOR.a = 1.0; }'), { middle: GREEN }, ['tint', 'a', 'mask']],
	['what lies behind it', 'b.gdshader', canvasItem('uniform sampler2D screen : hint_screen_texture, repeat_disable, filter_linear_mipmap;\nuniform float lod : hint_range(0.0, 5.0) = 0.0;\nvoid fragment() { COLOR = vec4(textureLod(screen, SCREEN_UV, lod).rgb, 1.0); }'), { middle: [216, 86, 63, 255], low: [35, 98, 111] }, ['lod']],
	['names that the browser keeps for itself', 'n.gdshader', canvasItem('uniform float input : hint_range(0.0, 1.0) = 1.0;\nfloat filter(float sample) { float half = sample; return half; }\nvoid fragment() { float output = filter(input); COLOR = vec4(0.0, output, 0.0, 1.0); }'), { middle: GREEN }, ['input']],
	['whole numbers in calls, as Godot lets them through', 'w.gdshader', canvasItem(`#define SOFT(a) clamp(a, 0, 1)
#define TIMES(n) for (int i = 0; i < n; i++)
struct Hit { int id; float far; };
float half_of(float a, int n) { return a * 0.5 * float(n); }
void fragment() {
	int n = max(3, 1); n = clamp(n, 0, 2); uvec2 u = min(uvec2(4u), 2u);
	Hit hit = Hit(1, 1.0);
	float r = sin(0) + pow(2, 2) + mix(-1, 1 + (1), 0.5) + half_of(2, 1) + SOFT(5.0) + smoothstep(0, 1, 1.0) + mod(4.0, 3) + max(0.0, 1) + min(1, 2.0);
	TIMES(2) { r += 1.0; }
	vec2 v = clamp(UV, 0, 1) + max(vec2(0.0), 0) + texture(TEXTURE, UV, 0).xy * 0.0 + min(UV, 2.0);
	COLOR = vec4(0.0, step(abs(r - 12.5), 0.01) * step(0.9, v.x) * float(n == 2 && u.x == 2u && hit.id == 1), 0.0, 1.0);
}`), { middle: GREEN }],
	['whole numbers that are worked out, named, or written another way', 'w2.gdshader', canvasItem(`#define ROWS 4
#define HALF_ROWS (ROWS / 2)
#define ZERO NOTHING
#define NOTHING 0
struct Edge { float max; float clamp; };
float pick(int n) { return 0.0; }
float pick(float x) { return 9.0; }
void fragment() {
	Edge edge; edge.max = 1.0; edge.clamp = 2.0;
	float r = mix(5 / 2, 0, 0.0) + sin(5 / 9) + sqrt(0x4) + sqrt(4u) + dFdx(1) + fwidth(ZERO) + pick(1) + sqrt((ROWS)) + sqrt(HALF_ROWS * 2) + max(0.5, ROWS) + edge.max + edge.clamp;
	COLOR = vec4(0.0, step(abs(r - 17.0), 0.01), 0.0, 1.0);
}`), { middle: GREEN }],
	['lists, structs, loops and switches', 'many.gdshader', canvasItem(`render_mode unshaded, blend_mix;
group_uniforms looks.deep;
uniform int kind : hint_enum("Red", "Green", "Blue:5") = 1;
uniform float levels[3];
instance uniform float mine = 1.0;
group_uniforms;
struct Paint { vec3 color; float much; };
const float PARTS[3] = { 0.25, 0.25, 0.5 };
const vec2[] AROUND = { vec2(0.0, 1.0), vec2(1.0, 0.0) };
#define TWICE(a) ((a) * 2.0)
Paint mixed(in Paint one, inout float sum) { sum += 1.0; one.much = clamp(one.much, 0.0, 1.0); return one; }
void fragment() {
	float sum = 0.0; int n = 0; uint bits = 5u & 4u;
	for (int i = 0; i < PARTS.length(); i++) { sum += PARTS[i]; }
	while (n < 3) { n++; if (n == 2) { continue; } }
	do { n--; } while (n > 0);
	Paint paint = Paint(vec3(0.0), 1.0);
	switch (kind) { case 0: paint.color.r = 1.0; break; case 1: paint.color.g = 1.0; break; default: paint.color.b = 1.0; }
	float calls = 0.0; paint = mixed(paint, calls);
	mat2 turn = mat2(vec2(1.0, 0.0), vec2(0.0, 1.0));
	vec2 at = turn * AROUND[0] + vec2(levels[0]);
	COLOR = vec4(paint.color * sum * calls * at.y * TWICE(0.5) * mine, bits == 4u ? 1.0 : 0.0);
}`), { middle: GREEN }, ['kind', 'mine']],
	['something handed from the corners', 'v.gdshader', canvasItem('varying vec2 handed;\nvarying flat int which;\nvarying vec3 more[2];\nvoid vertex() { handed = VERTEX; which = 3; more[1] = vec3(0.0, 1.0, 0.0); VERTEX += vec2(0.0) * (MODEL_MATRIX * vec4(VERTEX, 0.0, 1.0)).xy; }\nvoid fragment() { COLOR = vec4(more[1] * float(which) / 3.0 * step(-9999.0, handed.x), 1.0); }'), { middle: GREEN, topLeft: [null, null, null, 0] }],
	['a picture for a function', 'f.gdshader', canvasItem('uniform sampler2D map : source_color, filter_nearest, repeat_enable;\nvec4 soft(sampler2D from, vec2 at, vec2 size) { return texture(from, at + size) * 0.5 + texture(from, at - size) * 0.5; }\nvoid fragment() { vec4 a = soft(map, UV, 1.0 / vec2(textureSize(map, 0))); COLOR = vec4(0.0, a.a, 0.0, 1.0); }'), { middle: GREEN }, ['map']],
	['its own PI, and notes before the first word', 'pi.gdshader', '\uFEFF// A note: shader_type spatial;\r\n/* and\r\none */\r\nshader_type canvas_item;\r\nconst float PI = 3.0;\r\nvoid fragment() {\r\n\tCOLOR = vec4(0.0, PI / 3.0, 0.0, 1.0); // end }\r\n}\r\n', { middle: GREEN }],
	['a Godot text under another name', 'godot.glsl', canvasItem('void fragment() { COLOR = vec4(0.0, 1.0, 0.0, 1.0); }'), { middle: GREEN }],

	['mainImage', 'a.glsl', 'void mainImage(out vec4 fragColor, in vec2 fragCoord) { vec2 uv = fragCoord / iResolution.xy; fragColor = vec4(uv, step(0.0, iTime), 0.0); }', { topLeft: [5, 250, 255, 255], bottomRight: [250, 5, 255, 255] }, []],
	['short names made by #define', 'd.glsl', '#define R iResolution\n#define T (iTime + .0)\n#define rot(a) mat2(cos(a), sin(a), -sin(a), cos(a))\nvoid mainImage(out vec4 O, vec2 U) { U = (U - .5 * R.xy) / R.y; U *= rot(T * 0.); O = vec4(0, 1, 0, 1) * step(-9., U.x) + texture(iChannel0, U) * 0. + iMouse * 0. + float(iFrame) * 0.; }', { middle: GREEN }, ['iChannel0']],
	['a plain main of the first browsers', 'm.frag', '#ifdef GL_ES\nprecision mediump float;\n#endif\n#extension GL_OES_standard_derivatives : enable\nuniform vec2 u_resolution; uniform float u_time; uniform vec2 u_mouse;\nuniform sampler2D u_picture; varying vec2 v_texCoord;\nuniform float glow, size;\nvoid main() { vec2 st = gl_FragCoord.xy / u_resolution; float e = fwidth(st.x) * 0.0; gl_FragColor = vec4(0.0, glow * 2.0, e, 1.0) + texture2D(u_picture, v_texCoord) * 0.0; }', { middle: GREEN }, ['u_picture', 'glow', 'size']],
	['an out of its own', 'o.frag', '#version 330 core\nin vec2 TexCoord;\nlayout(location = 0) out vec4 FragColor;\nuniform vec3 tint_color = vec3(0.0, 1.0, 0.0);\nuniform bool on = true;\nvoid main()\n{\n    FragColor = on ? vec4(tint_color, 1.0) : vec4(TexCoord, 0.0, 1.0);\n}\n', { middle: GREEN }, ['tint_color', 'on']],
	['a function that the language has by now', 'r.frag', 'precision highp float;\nfloat round(float x) { return floor(x + 0.5); }\nuniform sampler2D texture;\nvoid main() { gl_FragData[0] = vec4(0.0, round(0.9), 0.0, 1.0) + texture2D(texture, vec2(0.5)) * 0.0; }', { middle: GREEN }, ['texture']],
	['a header that names its sliders', 'i.fs', `/*{ "ISFVSN": "2", "INPUTS": [
	{ "NAME": "level", "TYPE": "float", "MIN": 0.0, "MAX": 2.0, "DEFAULT": 1.0 }, { "NAME": "tint", "TYPE": "color", "DEFAULT": [0.0, 1.0, 0.0, 1.0] },
	{ "NAME": "flip", "TYPE": "bool", "DEFAULT": true }, { "NAME": "mode", "TYPE": "long", "VALUES": [0, 4], "LABELS": ["Off", "On"], "DEFAULT": 4 },
	{ "NAME": "spot", "TYPE": "point2D", "DEFAULT": [0.5, 0.5], "MIN": [0, 0], "MAX": [1, 1] }, { "NAME": "inputImage", "TYPE": "image" } ] }*/
void main() {
	vec4 picture = IMG_THIS_PIXEL(inputImage) + IMG_NORM_THIS_PIXEL(inputImage) + IMG_PIXEL(inputImage, spot * IMG_SIZE(inputImage)) + IMG_NORM_PIXEL(inputImage, isf_FragNormCoord);
	gl_FragColor = vec4(tint.rgb * level * (flip ? 1.0 : 0.0) * (mode == 4 ? 1.0 : 0.0), 1.0) + picture * 0.0 + TIME * 0.0 + RENDERSIZE.x * 0.0 + float(FRAMEINDEX + PASSINDEX) * 0.0 + DATE * 0.0;
}`, { middle: GREEN }, ['level', 'tint', 'flip', 'mode', 'spot', 'inputImage']],
	['the names of the pointer effects', 'w.glsl', 'precision highp float;\nuniform vec2 u_viewport; uniform vec2 u_pointer; uniform vec2 u_velocity; uniform float u_active; uniform vec3 u_accent; uniform int u_trail_count; uniform vec4 u_trail[12];\nout vec4 color;\nvoid main() { float sum = 0.0; for (int i = 0; i < u_trail_count; i++) sum += u_trail[i].z; color = vec4(0.0, u_active + sum, length(u_accent + u_velocity.xxy) * 0.0, 1.0) + u_viewport.x * 0.0 + u_pointer.x * 0.0; }', { middle: GREEN }]
];
/** [what it is, file name, text, why, its line, its word] */
const STOPS = [
	['a word nobody knows', 'u.gdshader', canvasItem('uniform float speed = 1.0;\n\nvoid fragment() {\n\tfloat a = speed;\n\tCOLOR = vec4(wobble, 0.0, 0.0, a);\n}'), 'unknown_word', 6, 'wobble'],
	['the same in vertex()', 'u2.gdshader', canvasItem('/* two\nlines */\nvoid vertex() {\n\tVERTEX.y += bounce * 2.0;\n}\nvoid fragment() { COLOR = vec4(1.0); }'), 'unknown_word', 5, 'bounce'],
	['a function nobody made', 'u3.glsl', '// one\nvoid mainImage(out vec4 c, in vec2 p) {\n\tc = vec4(noise3(p), 1.0);\n}', 'unknown_word', 3, 'noise3'],
	['what does not fit together', 't.gdshader', canvasItem('void fragment() {\n\tvec3 a = vec2(1.0, 2.0);\n\tCOLOR.rgb = a;\n}'), 'wrong_type', 3],
	['a whole number for one with a point, which Godot refuses as well', 'whole.gdshader', canvasItem('void fragment() {\n\tfloat a = 1;\n\tCOLOR = vec4(a);\n}'), 'wrong_type', 3],
	['a line without its end', 'e.frag', 'void main() {\n\tfloat a = 1.0\n\tgl_FragColor = vec4(a);\n}', 'unreadable', 3],
	['a bracket that stays open', 'br.gdshader', canvasItem('void fragment() {\n\tif (UV.x > 0.5) {\n\t\tCOLOR = vec4(1.0);\n}'), 'bracket', 2],
	['made for sparks', 'pa.gdshader', '\n\nshader_type particles;\nvoid start() {}', 'other_kind', 3],
	['needs another file', 'in.gdshader', canvasItem('#include "res://noise.gdshaderinc"\nvoid fragment() { COLOR = vec4(1.0); }'), 'other_file', 2],
	['draws in rounds', 'pass.fs', '/*{ "ISFVSN": "2", "PASSES": [{ "TARGET": "last", "PERSISTENT": true }, {}] }*/\nvoid main() { gl_FragColor = vec4(1.0); }', 'passes'],
	['only corners', 'vert.glsl', 'attribute vec3 position;\nvoid main() { gl_Position = vec4(position, 1.0); }', 'corners_only'],
	['only functions', 'lib.glsl', 'float half_of(float a) { return a * 0.5; }', 'no_start'],
	['nothing', 'empty.glsl', '  \n', 'empty'],
	['something else altogether', 'photo.glsl', 'GIF89a\0\0', 'unreadable'],
	['as long as a book', 'long.glsl', `void main() {}\n${'// and so on\n'.repeat(20_000)}`, 'too_long']
];

let bad = 0;
const check = async (what, work) => { try { await work(); console.log(`ok   ${what}`); } catch (error) { bad += 1; console.log(`BAD  ${what}: ${error.message}`); } };
try {
	for (const [what, name, text, paints, knobs] of PLAYS) await check(what, async () => {
		const is = await run(text, name);
		assert.equal(is.trouble, undefined, JSON.stringify(is.trouble));
		for (const [place, color] of Object.entries(paints)) near(is.at[place], color, place);
		if (knobs) assert.deepEqual(is.knobs, knobs);
	});
	for (const [what, name, text, why, line, word] of STOPS) await check(what, async () => {
		const { trouble } = await run(text, name);
		assert.equal(trouble?.why, why, JSON.stringify(trouble));
		if (line) assert.equal(trouble.line, line);
		if (word) assert.equal(trouble.word, word);
	});
	await check('a turned slider counts', async () => {
		const text = canvasItem('uniform float much : hint_range(0.0, 1.0) = 0.0;\nuniform vec4 tint : source_color = vec4(1.0);\nuniform bool on = false;\nvoid fragment() { COLOR = vec4(tint.rgb * much * (on ? 1.0 : 0.0), 1.0); }');
		near((await run(text, 'k.gdshader')).at.middle, [0, 0, 0, 255], 'at the start');
		near((await run(text, 'k.gdshader', { much: [1], tint: [0, 1, 0, 1], on: [1] })).at.middle, GREEN, 'turned');
	});
	for (const name of (await readdir(here('./fixtures/shaders'))).filter((one) => !one.endsWith('.mjs'))) {
		const text = await readFile(here(`./fixtures/shaders/${name}`), 'utf8');
		// Those for things are drawn by shader-things-browser-smoke.mjs and shader-graph-browser-smoke.mjs. A graph without a mode is one.
		if (text.includes('shader_type spatial') || (name.endsWith('.tres') && !/^mode = 1$/m.test(text))) continue;
		await check(`our own ${name}`, async () => {
			const is = await run(text, name);
			assert.equal(is.trouble, undefined, JSON.stringify(is.trouble));
			assert.ok(is.colors > 200, `it paints something: ${is.colors} colours`);
		});
	}
} finally {
	await browser.close();
}
console.log(bad ? `${bad} wrong` : 'all right');
process.exit(bad ? 1 : 0);
