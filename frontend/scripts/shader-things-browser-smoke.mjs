// Shaders on a ball, a plane and a cube, drawn by a real browser: what Godot's 3D files can ask for, each with what
// it has to paint, and flat files laid on a thing. Every file here that is not an old one was given to Godot 4.8 as well.
// Run from frontend: node scripts/shader-things-browser-smoke.mjs (no server and no build needed)
//   --texts prints the Godot files, to ask Godot itself about them
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const spatial = (body, modes = 'unshaded') => `shader_type spatial;\n${modes ? `render_mode ${modes};\n` : ''}${body}`;
const GREEN = [0, 255, 0], GROUND = [51, 51, 51];
const green = (when) => `ALBEDO = vec3(0.0, float(${when}), 0.0);`;
const front = { around: 0, above: 0, near: 1 }, above = { around: 0, above: 1.5, near: 1 };

/** [what it is, the thing, text, what it paints, where it is looked at from, old] */
const SOLID = [
	['a ball in front of the ground', 'ball', spatial('void fragment() { ALBEDO = vec3(1.0, 0.0, 0.0); }'), { middle: [255, 0, 0], corner: GROUND }],
	['it looks at us from its middle', 'ball', spatial('void fragment() { ALBEDO = NORMAL * 0.5 + 0.5; }'), { middle: [188, 188, 255], high: [188, 218, null], rightOf: [218, 188, null] }, front],
	['its picture stands upright on a cube', 'cube', spatial('void fragment() { ALBEDO = vec3(UV, 0.0); }'), { middle: [188, 188, 0], high: [188, null, 0], rightOf: [null, 188, 0] }, front],
	['colours that are written stay what they are', 'cube', spatial('uniform vec4 tint : source_color = vec4(0.5, 0.25, 0.75, 1.0);\nvoid fragment() { ALBEDO = tint.rgb; }'), { middle: [128, 64, 191] }, front],
	['a white picture where a colour one is asked for', 'ball', spatial('uniform sampler2D albedo_picture : source_color;\nvoid fragment() { ALBEDO = texture(albedo_picture, UV).rgb; }'), { middle: [255, 255, 255] }],
	['corners that move', 'ball', spatial('void vertex() { VERTEX *= 0.3; }\nvoid fragment() { ALBEDO = vec3(0.0, 1.0, 0.0); }'), { middle: GREEN, high: GROUND }, front],
	['what the corners hand over', 'plane', spatial('varying vec3 world;\nvarying flat int id;\nvoid vertex() { world = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz; id = VERTEX_ID; }\nvoid fragment() { ALBEDO = vec3(0.0, step(abs(world.y), 0.001) * step(abs(world.x), 0.2), 0.0); }'), { middle: GREEN }, above],
	['half see-through over the ground', 'ball', spatial('void fragment() { ALBEDO = vec3(1.0, 0.0, 0.0); ALPHA = 0.5; }'), { middle: [153, 26, 26] }],
	['added to it', 'ball', spatial('void fragment() { ALBEDO = vec3(0.0, 1.0, 0.0); ALPHA = 0.4; }', 'unshaded, blend_add'), { middle: [51, 153, 51] }],
	['holes', 'ball', spatial('void fragment() { ALBEDO = vec3(0.0, 1.0, 0.0); if (UV.y < 0.4) { discard; } }', 'unshaded, cull_back'), { low: GREEN, high: GROUND }, front],
	['cut off where it is thin', 'ball', spatial('void fragment() { ALBEDO = vec3(0.0, 1.0, 0.0); ALPHA = UV.y; ALPHA_SCISSOR_THRESHOLD = 0.4; }'), { low: GREEN, high: GROUND }, front],
	['only its inside', 'ball', spatial(`void fragment() { ${green('!FRONT_FACING && NORMAL.z > 0.9')} }`, 'unshaded, cull_front'), { middle: GREEN }, front],
	['it finds its way back from the screen', 'cube', spatial(`void fragment() { vec4 at = INV_PROJECTION_MATRIX * vec4(SCREEN_UV * 2.0 - 1.0, FRAGCOORD.z, 1.0); ${green('distance(at.xyz / at.w, VERTEX) < 0.03')} }`), { middle: GREEN, low: GREEN, rightOf: GREEN }],
	['and to the world', 'cube', spatial(`void fragment() { vec3 world = (INV_VIEW_MATRIX * vec4(VERTEX, 1.0)).xyz; ${green('abs(max(abs(world.x), max(abs(world.y), abs(world.z))) - 0.5) < 0.01 && distance(CAMERA_POSITION_WORLD, world) > 0.5')} }`), { middle: GREEN, high: GREEN }],
	['nothing behind it, as far as it can see', 'ball', spatial(`uniform sampler2D depth : hint_depth_texture;\nvoid fragment() { float d = texture(depth, SCREEN_UV).r; vec4 at = INV_PROJECTION_MATRIX * vec4(SCREEN_UV * 2.0 - 1.0, d, 1.0); ${green('at.z / at.w < VERTEX.z - 1.0')} }`), { middle: GREEN }],
	['what it looks through to', 'plane', spatial('uniform sampler2D screen : hint_screen_texture;\nvoid fragment() { ALBEDO = texture(screen, SCREEN_UV).rgb; }'), { middle: [216, 86, 63], corner: [35, 98, 111] }, above],
	['a plane that fills the screen', 'plane', spatial('void vertex() { POSITION = vec4(VERTEX.xz, 1.0, 1.0); }\nvoid fragment() { ALBEDO = vec3(0.0, 1.0, 0.0); }', 'unshaded, cull_disabled'), { middle: GREEN, corner: GREEN, high: GREEN }],
	['corners in the world', 'plane', spatial('void vertex() { VERTEX.y += 0.0; }\nvoid fragment() { ALBEDO = vec3(0.0, 1.0, 0.0); }', 'unshaded, world_vertex_coords'), { middle: GREEN }, above],
	['corners that it places itself', 'ball', spatial('void vertex() { VERTEX = (MODELVIEW_MATRIX * vec4(VERTEX, 1.0)).xyz; NORMAL = MODELVIEW_NORMAL_MATRIX * NORMAL; }\nvoid fragment() { ALBEDO = NORMAL * 0.5 + 0.5; }', 'unshaded, skip_vertex_transform'), { middle: [188, 188, 255], corner: GROUND }, front],
	['a light of its own', 'ball', spatial(`void fragment() { ALBEDO = vec3(0.0, 1.0, 0.0); }\nvoid light() { DIFFUSE_LIGHT += step(0.3, dot(NORMAL, LIGHT)) * LIGHT_COLOR / PI * ATTENUATION; SPECULAR_LIGHT += vec3(0.0) * ALBEDO * ROUGHNESS; }`, 'ambient_light_disabled, specular_disabled'), { middle: GREEN, lowLeft: [0, 0, 0] }, front],
	['kinds of pictures that nobody has', 'ball', spatial('uniform samplerCube sky : source_color;\nuniform sampler2DArray stack;\nuniform sampler3D cloud;\nuniform sampler2D four[2];\nuniform isampler2D numbers;\nuniform sampler2D plain : hint_default_black;\nvoid fragment() { ALBEDO = vec3(0.0, texture(sky, NORMAL).r * texture(stack, vec3(UV, 0.0)).g * texture(cloud, VERTEX).b * texture(four[1], UV).r * min(1.0, float(texture(numbers, UV).r)) - texture(plain, UV).r, 0.0); }'), { middle: GREEN }],
	['names that only newer Godots know', 'ball', spatial(`void vertex() { if (IS_MULTIVIEW || BONE_INDICES.x > 9u || BONE_WEIGHTS.x > 2.0) { VERTEX *= 0.0; } VERTEX = (MAIN_CAM_INV_VIEW_MATRIX * VIEW_MATRIX * vec4(VERTEX, 1.0)).xyz; Z_CLIP_SCALE = 1.0; }\nvoid fragment() { BENT_NORMAL_MAP = vec3(0.5, 0.5, 1.0); ${green('distance(LIGHT_VERTEX, VERTEX) < 0.001 && !IS_MULTIVIEW')} }\nvoid light() { if (!LIGHT_IS_AREA) { DIFFUSE_LIGHT += LIGHT_COLOR / PI; } SPECULAR_LIGHT += vec3(0.0); }`, 'ambient_light_disabled, specular_disabled'), { middle: [0, 251, 0] }],
	['without a second place on a picture it is 0', 'ball', spatial(`void fragment() { ${green('UV2 == vec2(0.0)')} }`), { middle: GREEN }],
	['an older Godot file', 'ball', spatial('uniform vec4 albedo : hint_color = vec4(0.0, 1.0, 0.0, 1.0);\nuniform sampler2D texture_albedo : hint_albedo;\nuniform sampler2D bumps : hint_normal;\nvoid vertex() { UV = UV * 2.0; vec4 world = WORLD_MATRIX * vec4(VERTEX, 1.0); }\nvoid fragment() { vec3 world = (CAMERA_MATRIX * vec4(VERTEX, 1.0)).xyz; ALBEDO = albedo.rgb * texture(texture_albedo, UV).rgb; NORMALMAP = texture(bumps, UV).rgb; NORMALMAP_DEPTH = 1.0; TRANSMISSION = vec3(0.0) * world; }', 'unshaded, depth_draw_opaque'), { middle: GREEN }, front, true]
];
/** [what it is, its modes, text]: the brighter side first. */
const LIT = [
	['light comes from above and the right', spatial('void fragment() { ALBEDO = vec3(0.7); ROUGHNESS = 1.0; }', ''), 'highRight', 'lowLeft'],
	['bumps that look up are brighter', spatial('void fragment() { ALBEDO = vec3(0.7); NORMAL_MAP = vec3(0.5, UV.x < 0.5 ? 0.9 : 0.1, 1.0); }', ''), 'leftOf', 'rightOf', 'cube'],
	['and those that look right', spatial('void fragment() { ALBEDO = vec3(0.7); NORMAL_MAP = vec3(UV.y < 0.5 ? 0.9 : 0.1, 0.5, 1.0); }', ''), 'high', 'low', 'cube'],
	['metal mirrors the sky', spatial('void fragment() { ALBEDO = vec3(0.9); METALLIC = 1.0; ROUGHNESS = 0.1; }', ''), 'high', 'low'],
	['what glows needs no light', spatial('void fragment() { ALBEDO = vec3(0.0); EMISSION = vec3(UV.y > 0.5 ? 0.9 : 0.0); }', ''), 'low', 'high'],
	['what is shut off gets less of the sky', spatial('void fragment() { ALBEDO = vec3(0.7); AO = UV.x < 0.5 ? 1.0 : 0.0; AO_LIGHT_AFFECT = 1.0; }', ''), 'leftOf', 'rightOf', 'cube']
];
const FLAT = [
	['a flat Godot file on a plane', 'plane', 'a.gdshader', 'shader_type canvas_item;\nvoid fragment() { COLOR = vec4(UV, 0.0, 1.0); }', (at) => at.leftOf[0] < at.rightOf[0] && at.high[1] < at.low[1] && at.middle[2] < 10, above],
	['a GLSL file on a cube', 'cube', 'b.frag', 'uniform vec2 u_resolution;\nvoid main() { vec2 at = gl_FragCoord.xy / u_resolution; gl_FragColor = vec4(at, 0.0, 1.0); }', (at) => at.leftOf[0] < at.rightOf[0] && at.high[1] > at.low[1] && at.middle[2] < 10, front],
	['its holes stay holes', 'ball', 'c.gdshader', 'shader_type canvas_item;\nvoid fragment() { COLOR = vec4(0.0, 1.0, 0.0, step(0.5, UV.y)); }', (at) => at.low[1] > 120 && Math.abs(at.middle[1] - at.middle[0]) >= 0 && at.low[0] < 10 && at.corner[0] === GROUND[0], front],
	['one that moves its corners fills the thing', 'cube', 'd.gdshader', 'shader_type canvas_item;\nvoid vertex() { VERTEX.x += 0.0; }\nvoid fragment() { COLOR = vec4(0.0, 1.0, 0.0, 1.0); }', (at) => at.high[1] > 120 && at.high[0] < 10 && at.leftOf[0] < 10, front]
];

if (process.argv.includes('--texts')) {
	const own = await Promise.all(['jelly', 'pond'].map(async (name) => [name, await readFile(here(`./fixtures/shaders/${name}.gdshader`), 'utf8')]));
	console.log(JSON.stringify(Object.fromEntries([...SOLID.filter((one) => !one[5]).map(([what, , text]) => [what, text]), ...LIT.map(([what, text]) => [what, text]), ...own])));
	process.exit(0);
}

const [{ build }, { chromium }] = [await import('esbuild'), await import('playwright')];
const bundle = await build({
	stdin: { contents: `export { readShader } from './readShader'; export { ShaderPlayer } from './shaderPlayer'; export { ownMesh } from './things'; export { firstLook } from './thingStage';`, resolveDir: here('../src/lib/shaders'), loader: 'ts' },
	bundle: true, format: 'iife', globalName: 'shaders', write: false, target: 'es2022'
});
const browser = await chromium.launch({ headless: true, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage(), said = [];
page.on('console', (line) => { if (/WebGL|GL_|INVALID/.test(line.text())) said.push(line.text()); });
await page.setContent('<body></body>');
// Without a graphics card, beside other work, one picture can need seconds.
await page.evaluate(() => { globalThis.__wabiShaderPatience = 30; });
await page.addScriptTag({ content: bundle.outputFiles[0].text });

const run = async (text, name, thing, look, { turns = [], width = 240, keep = null } = {}) => {
	said.length = 0;
	const is = await page.evaluate(async ({ text, name, thing, look, turns, width, keep }) => {
		const read = shaders.readShader(text, name);
		if (read.trouble) return { trouble: read.trouble };
		const canvas = document.body.appendChild(document.createElement('canvas'));
		try {
			return await new Promise((done) => {
				const player = new shaders.ShaderPlayer(canvas, read.plan, {
					room: () => width, most: width, frames: 30, thing: { mesh: shaders.ownMesh(thing), look: look ?? shaders.firstLook(thing === 'plane'), ground: [0.2, 0.2, 0.2] },
					ontrouble: (trouble) => done({ trouble, late: true }),
					onshown: () => setTimeout(() => { for (const turn of turns) player.turn(...turn); setTimeout(() => player.stop(), keep ? 1500 : 60); }, 0),
					onstopped: (still) => {
						const { width, height } = still, pen = still.getContext('2d');
						done({ leftOut: read.plan.leftOut, picture: keep ? still.toDataURL('image/png') : null, colors: new Set(new Uint32Array(pen.getImageData(0, 0, width, height).data.buffer)).size, at: Object.fromEntries([['middle', 0.5, 0.5], ['corner', 0.02, 0.97], ['high', 0.5, 0.25], ['low', 0.5, 0.75], ['leftOf', 0.36, 0.5], ['rightOf', 0.64, 0.5], ['highRight', 0.6, 0.35], ['lowLeft', 0.4, 0.75]]
							.map(([place, x, y]) => [place, [...pen.getImageData(Math.floor(x * width), Math.floor(y * height), 1, 1).data].slice(0, 3)])) });
					}
				});
				void player.begin(false);
			});
		} finally { canvas.remove(); }
	}, { text, name, thing, look, turns, width, keep });
	assert.equal(is.trouble, undefined, JSON.stringify(is.trouble));
	assert.deepEqual(said, [], 'the browser complains');
	return is;
};
const near = (is, wanted, words) => assert.ok(wanted.every((one, n) => one === null || Math.abs(is[n] - one) <= 16), `${words}: ${is}, not ${wanted}`);
let bad = 0;
const check = async (what, work) => { try { await work(); console.log(`ok   ${what}`); } catch (error) { bad += 1; console.log(`BAD  ${what}: ${error.message}`); } };
try {
	for (const [what, thing, text, paints, look] of SOLID) await check(what, async () => {
		const { at } = await run(text, 's.gdshader', thing, look);
		for (const [place, color] of Object.entries(paints)) near(at[place], color, place);
	});
	for (const [what, text, bright, dark, thing = 'ball'] of LIT) await check(what, async () => {
		const { at } = await run(text, 's.gdshader', thing, front), sum = (place) => at[place][0] + at[place][1] + at[place][2];
		assert.ok(sum(bright) > sum(dark) + 40, `${bright} ${at[bright]}, ${dark} ${at[dark]}`);
	});
	for (const [what, thing, name, text, fits, look] of FLAT) await check(what, async () => { const { at } = await run(text, name, thing, look); assert.ok(fits(at), JSON.stringify(at)); });
	await check('dragging to the right brings its left side to us', async () => {
		const text = spatial('void fragment() { ALBEDO = abs(NORMAL); ALBEDO = vec3(0.0); vec3 world = (INV_VIEW_MATRIX * vec4(NORMAL, 0.0)).xyz; ALBEDO = vec3(step(0.9, -world.x), step(0.9, world.z), step(0.9, world.y)); }');
		near((await run(text, 's.gdshader', 'cube', front)).at.middle, [0, 255, 0], 'before');
		near((await run(text, 's.gdshader', 'cube', front, { turns: [[Math.PI / 2, 0]] })).at.middle, [255, 0, 0], 'turned');
		near((await run(text, 's.gdshader', 'cube', front, { turns: [[0, 9]] })).at.middle, [0, 0, 255], 'from above');
	});
	await check('it says so when a file asks for what lies behind', async () => {
		assert.deepEqual((await run(spatial('uniform sampler2D depth : hint_depth_texture;\nvoid fragment() { ALBEDO = vec3(texture(depth, UV).r); }'), 's.gdshader', 'ball')).leftOut, ['behind']);
	});
	for (const [name, thing] of [['jelly', 'ball'], ['pond', 'plane'], ['jelly', 'cube']]) await check(`our own ${name} on a ${thing}`, async () => {
		const shots = process.env.WABI_SMOKE_SCREENSHOTS, is = await run(await readFile(here(`./fixtures/shaders/${name}.gdshader`), 'utf8'), `${name}.gdshader`, thing, null, { width: shots ? 720 : 240, keep: shots });
		assert.ok(is.colors > 200, `it paints something: ${is.colors} colours`);
		if (shots) await (await import('node:fs/promises')).writeFile(`${shots}/thing-${name}-${thing}.png`, Buffer.from(is.picture.split(',')[1], 'base64'));
	});
} finally {
	await browser.close();
}
console.log(bad ? `${bad} wrong` : 'all right');
process.exit(bad ? 1 : 0);
