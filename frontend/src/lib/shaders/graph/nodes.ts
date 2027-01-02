/**
 * What each box of a Godot graph is: its ports, and the line of Godot's shader language that it stands for.
 * `$0` is what comes in at the first port and `@0` what goes out at the first one. Each was held against
 * the code that Godot 4.8 writes for the same box, and comes to the same.
 */
import type { Kind } from './graph';
import { fileOf, isMade, lastName, numbers, pieceOf, type Piece, type Tres, type Value } from './readTres';

/** A port: its name, its kind, and what stands there without a wire (numbers, or a word such as `UV`). */
export type In = [name: string, kind: Kind, start?: number[] | string];
export type Words = string | ((given: string[]) => string);
export interface Box {
	title: string;
	ins: In[];
	outs: [name: string, kind: Kind][];
	/** One line for the first port that goes out. It may hang on what comes in: an empty text where nothing does. */
	line?: Words;
	/** Several lines, where `@0` and the others are there already. */
	block?: Words;
	/** `uniform`s and the like, and functions, each once. */
	before?: string;
	once?: [string, string];
	/** What has to happen at the corners first. */
	corners?: string;
	holds?: string;
	color?: string;
	knob?: string;
	words?: string;
	/** Its first port can't be taken apart into its numbers. */
	whole?: boolean;
	/** It does its work though nothing comes out of it. */
	sets?: boolean;
	/** Wabi can't play it. The title says what it is. */
	strange?: boolean;
}
/** A picture that a box brings along or names, for the place called `place`. */
export interface Hung { place: string; title: string; value: Value | undefined }
export interface Around {
	tres: Tres;
	/** `spatial`, `canvas_item` and so on, and `vertex`, `fragment` … */
	kind: string;
	stage: string;
	number: number;
	/** Every slider of the file, for the boxes that point to one. */
	knobs: ReadonlyMap<string, Piece>;
	/** What the corners hand over, by name. */
	travels: ReadonlyMap<string, Kind>;
	/** What the box says on the place where it lies: some keep their lines there. */
	own: (name: string) => Value | undefined;
	hang: (picture: Hung) => void;
}

/** The kinds of ports, as their numbers in a file. */
export const KINDS: Kind[] = ['float', 'int', 'uint', 'vec2', 'vec3', 'vec4', 'bool', 'mat4', 'sampler2D'];
const SIZES: Partial<Record<Kind, number>> = { float: 1, int: 1, uint: 1, bool: 1, vec2: 2, vec3: 3, vec4: 4, mat4: 12 };
const VECTORS: Kind[] = ['vec2', 'vec3', 'vec4'];

/** A number as the language writes it. */
export function written(value: number, kind: Kind = 'float'): string {
	if (kind === 'bool') return value ? 'true' : 'false';
	if (kind === 'int') return String(Math.trunc(value) || 0);
	if (kind === 'uint') return `${Math.max(0, Math.trunc(value) || 0)}u`;
	if (!Number.isFinite(value)) return value > 0 ? '1e38' : value < 0 ? '-1e38' : '0.0';
	const short = String(Number(value.toPrecision(8)));
	return /[.e]/.test(short) ? short : `${short}.0`;
}
/** All the numbers of a kind. One number stands for all of them, and too few are filled up with 0. */
export function full(value: number[] | null, kind: Kind): number[] {
	return Array.from({ length: SIZES[kind] ?? 0 }, (_, n) => (value?.length === 1 && kind !== 'mat4' ? value[0] : value?.[n] ?? (kind === 'mat4' && n % 4 === 0 && n < 9 ? 1 : 0)));
}
export function literal(value: number[] | null, kind: Kind): string {
	// Godot writes the three directions of a matrix row by row, and the language wants them one after the other.
	if (kind === 'mat4' && value?.length === 16) return `mat4(${[0, 4, 8, 12].map((n) => `vec4(${value.slice(n, n + 4).map((one) => written(one)).join(', ')})`).join(', ')})`;
	const all = full(value, kind).map((one) => written(one, kind));
	if (kind === 'mat4') return `mat4(${[0, 1, 2].map((n) => `vec4(${all[n]}, ${all[n + 3]}, ${all[n + 6]}, 0.0)`).join(', ')}, vec4(${all[9]}, ${all[10]}, ${all[11]}, 1.0))`;
	return all.length === 1 ? all[0] : `${kind}(${all.join(', ')})`;
}
const hex = (color: number[]): string => `#${color.slice(0, 3).map((one) => Math.round(Math.min(1, Math.max(0, one)) * 255).toString(16).padStart(2, '0')).join('')}`;
/** Numbers that are short enough for a box. */
export const shortly = (value: number[] | null, kind: Kind): string => (kind === 'bool' ? (value?.[0] ? 'true' : 'false') : kind === 'mat4' ? '' : full(value, kind).map((one) => String(Number(one.toPrecision(4)))).join(', '));

type Maker = (has: (name: string) => Value | undefined, around: Around) => Box;
const whole = (value: Value | undefined, usual = 0): number => (typeof value === 'number' ? Math.trunc(value) : usual);
const text = (value: Value | undefined): string => (typeof value === 'string' ? value : '');
/** `Sin:sin($0)`, or `Sin` alone for a function of that name. */
const table = (words: string): { title: string; line: string }[] => words.split('|').map((one) => { const [title, line] = one.split(':'); return { title, line: line ?? `${title[0].toLowerCase()}${title.slice(1)}($0)` }; });
const pick = <T,>(all: T[], at: number): T => all[at] ?? all[0];

const FLOAT_FUNCTIONS = table('Sin|Cos|Tan|ASin:asin($0)|ACos:acos($0)|ATan:atan($0)|SinH:sinh($0)|CosH:cosh($0)|TanH:tanh($0)|Log|Exp|Sqrt|Abs|Sign|Floor|Round|Ceil|Fract|Saturate:min(max($0, 0.0), 1.0)|Negate:-($0)|ACosH:acosh($0)|ASinH:asinh($0)|ATanH:atanh($0)|Degrees|Exp2|InverseSqrt:inversesqrt($0)|Log2|Radians|Reciprocal:1.0 / ($0)|RoundEven|Trunc|One minus:1.0 - $0');
const VECTOR_FUNCTIONS = table('Normalize|Saturate:max(min($0, K(1.0)), K(0.0))|Negate:-($0)|Reciprocal:1.0 / ($0)|Abs|ACos:acos($0)|ACosH:acosh($0)|ASin:asin($0)|ASinH:asinh($0)|ATan:atan($0)|ATanH:atanh($0)|Ceil|Cos|CosH:cosh($0)|Degrees|Exp|Exp2|Floor|Fract|InverseSqrt:inversesqrt($0)|Log|Log2|Radians|Round|RoundEven|Sign|Sin|SinH:sinh($0)|Sqrt|Tan|TanH:tanh($0)|Trunc|One minus:K(1.0) - $0');
const FLOAT_OPS = table('Add:$0 + $1|Subtract:$0 - $1|Multiply:$0 * $1|Divide:$0 / $1|Remainder:mod($0, $1)|Power:pow($0, $1)|Max:max($0, $1)|Min:min($0, $1)|ATan2:atan($0, $1)|Step:step($0, $1)');
const VECTOR_OPS = table('Add:$0 + $1|Subtract:$0 - $1|Multiply:$0 * $1|Divide:$0 / $1|Remainder:mod($0, $1)|Power:pow($0, $1)|Max:max($0, $1)|Min:min($0, $1)|Cross:cross($0, $1)|ATan2:atan($0, $1)|Reflect:reflect($0, $1)|Step:step($0, $1)');
const WHOLE_OPS = table('Add:$0 + $1|Subtract:$0 - $1|Multiply:$0 * $1|Divide:$0 / $1|Remainder:$0 % $1|Max:max($0, $1)|Min:min($0, $1)|Bitwise AND:$0 & $1|Bitwise OR:$0 \\| $1|Bitwise XOR:$0 ^ $1|Shift left:$0 << $1|Shift right:$0 >> $1'.replace('\\|', '\u0001')).map((one) => ({ ...one, line: one.line.replace('\u0001', '|') }));
const MATRIX_OPS = table('A × B:$0 * $1|B × A:$1 * $0|A × B, part by part:matrixCompMult($0, $1)|B × A, part by part:matrixCompMult($1, $0)|A + B:$0 + $1|A − B:$0 - $1|B − A:$1 - $0|A / B:$0 / $1|B / A:$1 / $0');
const MATRIX_VECTOR = table('A × B:($0 * vec4($1, 1.0)).xyz|B × A:(vec4($1, 1.0) * $0).xyz|A × B, turn only:($0 * vec4($1, 0.0)).xyz|B × A, turn only:(vec4($1, 0.0) * $0).xyz');

/** For each of the three colours by itself. */
const each = (low: string, high: string): string => ['x', 'y', 'z'].map((part) => `{ float base = $0.${part}; float blend = $1.${part}; if (base < 0.5) { @0.${part} = ${low}; } else { @0.${part} = ${high}; } }`).join('\n');
const BLENDS: { title: string; line?: string; block?: string }[] = [
	{ title: 'Screen', line: 'vec3(1.0) - (vec3(1.0) - $0) * (vec3(1.0) - $1)' }, { title: 'Difference', line: 'abs($0 - $1)' }, { title: 'Darken', line: 'min($0, $1)' }, { title: 'Lighten', line: 'max($0, $1)' },
	{ title: 'Overlay', block: each('2.0 * base * blend', '1.0 - 2.0 * (1.0 - blend) * (1.0 - base)') },
	{ title: 'Dodge', line: '($0) / (vec3(1.0) - $1)' }, { title: 'Burn', line: 'vec3(1.0) - (vec3(1.0) - $0) / ($1)' },
	{ title: 'Soft light', block: each('(base * (blend + 0.5))', '(1.0 - (1.0 - base) * (1.0 - (blend - 0.5)))') },
	{ title: 'Hard light', block: each('(base * (2.0 * blend))', '(1.0 - (1.0 - base) * (1.0 - 2.0 * (blend - 0.5)))') }
];
const COLOR_FUNCTIONS: { title: string; block: string }[] = [
	{ title: 'Grayscale', block: 'float max1 = max(c.r, c.g);\nfloat max2 = max(max1, c.b);\n@0 = vec3(max2, max2, max2);' },
	{ title: 'HSV to RGB', block: 'vec4 K = vec4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);\nvec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);\n@0 = c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);' },
	{ title: 'RGB to HSV', block: 'vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);\nvec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));\nvec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));\nfloat d = q.x - min(q.w, q.y);\nfloat e = 1.0e-10;\n@0 = vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);' },
	{ title: 'Sepia', block: 'float r = (c.r * .393) + (c.g *.769) + (c.b * .189);\nfloat g = (c.r * .349) + (c.g *.686) + (c.b * .168);\nfloat b = (c.r * .272) + (c.g *.534) + (c.b * .131);\n@0 = vec3(r, g, b);' },
	{ title: 'Linear to sRGB', block: 'const vec3 a = vec3(0.055f);\n@0 = mix((vec3(1.0f) + a) * pow(c.rgb, vec3(1.0f / 2.4f)) - a, 12.92f * c.rgb, lessThan(c.rgb, vec3(0.0031308f)));' },
	{ title: 'sRGB to linear', block: '@0 = mix(pow((c.rgb + vec3(0.055)) * (1.0 / (1.0 + 0.055)), vec3(2.4)), c.rgb * (1.0 / 12.92), lessThan(c.rgb, vec3(0.04045)));' }
];

/** Mix, step and the like: for numbers, for vectors, and for a vector with a number at some of its ports. */
const MIXED: [Kind, Kind][] = [['float', 'float'], ['vec2', 'vec2'], ['vec2', 'float'], ['vec3', 'vec3'], ['vec3', 'float'], ['vec4', 'vec4'], ['vec4', 'float']];
/** `s` marks the ports that hold a number where one may. */
const mixed = (title: string, line: string, ports: [string, number, boolean][]): Maker => (has) => {
	const [kind, other] = pick(MIXED, whole(has('op_type')));
	return { title, ins: ports.map(([name, start, small]) => [name, small ? other : kind, [start]]), outs: [['', kind]], line };
};
const vectors = (title: string, line: string, names: string[], usual: number, out?: Kind): Maker => (has) => {
	const kind = pick(VECTORS, whole(has('op_type'), usual));
	return { title, ins: names.map((name) => [name, kind, [0]]), outs: [['', out ?? kind]], line };
};

const BEHIND = 'hint_depth_texture', ROUGH = 'hint_normal_roughness_texture';
const FILTERS = ['', 'filter_nearest', 'filter_linear', 'filter_nearest_mipmap', 'filter_linear_mipmap', 'filter_nearest_mipmap_anisotropic', 'filter_linear_mipmap_anisotropic'];
/** What is said about a picture behind its name. */
const hints = (...all: (string | undefined)[]): string => { const said = all.filter(Boolean); return said.length ? ` : ${said.join(', ')}` : ''; };
const pictureHints = (has: (name: string) => Value | undefined): string => hints(
	['', 'source_color', 'hint_normal', 'hint_anisotropy'][whole(has('texture_type'))],
	// For bumps and the like Godot says nothing about what stands there meanwhile.
	whole(has('texture_type')) < 2 ? ['', 'hint_default_black', 'hint_default_transparent'][whole(has('color_default'))] : '',
	['', 'hint_screen_texture', BEHIND, ROUGH][whole(has('texture_source'))],
	FILTERS[whole(has('texture_filter'))],
	['', 'repeat_enable', 'repeat_disable'][whole(has('texture_repeat'))]
);
/** A picture read at the first port, and in the size of the second one where somebody gave one. */
const read = (from: string, given: string[]): string => (given[1] ? `textureLod(${from}, $0, $1)` : `texture(${from}, $0)`);
/** From what hangs at the third port. */
const handed = (given: string[]): string => `@0 = ${given[2] ? read('$2', given) : 'vec4(0.0)'};`;
const short = (stage: string) => ({ vertex: 'vtx', fragment: 'frg', light: 'lgt' })[stage] ?? stage;
const fromHere = (value: Value | undefined, tres: Tres): string | undefined => { const path = fileOf(tres, value); return path ? lastName(path) : undefined; };

/** One that can be turned: `uniform float speed : hint_range(0.0, 5.0) = 1.0;`. */
const knob = (kind: Kind, title: string, hint: (has: (name: string) => Value | undefined) => string = () => ''): Maker => (has) => {
	const name = text(has('parameter_name')), start = numbers(has('default_value'));
	const way = ['', 'global ', 'instance ', 'instance '][whole(has('qualifier'))] ?? '';
	// A matrix to turn lies the other way round here than one that stays: that is how Godot writes it, and so it plays.
	// An `instance uniform` can't say what it starts with any other way, so the value stays either way.
	return { title: name || title, ins: [], outs: [['', kind]], line: name, knob: name, strange: !name, before: `${way}uniform ${kind} ${name}${hint(has)}${has('default_value_enabled') === true ? ` = ${literal(kind === 'mat4' && start ? [0, 3, 6, 1, 4, 7, 2, 5, 8, 9, 10, 11].map((n) => start[n] ?? 0) : start ?? (title === 'Color' ? [1] : null), kind)}` : ''};` };
};
const pictureKnob = (kind: Kind): Maker => (has, around) => {
	const name = text(has('parameter_name'));
	around.hang({ place: name, title: name, value: undefined });
	return { title: name || 'Texture', ins: [], outs: [['', kind]], line: name, knob: name, strange: !name, before: `uniform ${kind} ${name}${pictureHints(has)};` };
};
const constant = (kind: Kind, title: string): Maker => (has) => {
	const value = numbers(has('constant')) ?? (title === 'Color' ? [1, 1, 1, 1] : kind === 'vec4' ? [0, 0, 0, 1] : null);
	return { title, ins: [], outs: [['', kind]], line: literal(value, kind), holds: shortly(value, kind), color: title === 'Color' ? hex(value!) : undefined };
};
/** A picture of a kind that nobody has, such as a stack of them. */
const stacked = (title: string, kind: Kind, name: string, prop: string): Maker => (has, { stage, number, tres }) => {
	const place = `${name}_${short(stage)}_${number}`, port = whole(has('source')) === 1;
	return { title: fromHere(has(prop), tres) ?? title, ins: [['uv', 'vec3', 'vec3(UV, 0.0)'], ['lod', 'float'], ['sampler', kind]], outs: [['color', 'vec4']], block: port ? handed : (given) => `@0 = ${read(place, given)};`, before: port ? undefined : `uniform ${kind} ${place}${hints(['', 'source_color', 'hint_normal'][whole(has('texture_type'))])};` };
};

const NOISE = '// 3D Noise with friendly permission by Inigo Quilez\nvec3 hash_noise_range( vec3 p ) {\n\tp *= mat3(vec3(127.1, 311.7, -53.7), vec3(269.5, 183.3, 77.1), vec3(-301.7, 27.3, 215.3));\n\treturn 2.0 * fract(fract(p)*4375.55) -1.;\n}';
const TRIPLANAR = `vec4 triplanar_texture(sampler2D p_sampler, vec3 p_weights, vec3 p_triplanar_pos) {
	vec4 samp = vec4(0.0);
	samp += texture(p_sampler, p_triplanar_pos.xy) * p_weights.z;
	samp += texture(p_sampler, p_triplanar_pos.xz) * p_weights.y;
	samp += texture(p_sampler, p_triplanar_pos.zy * vec2(-1.0, 1.0)) * p_weights.x;
	return samp;
}
uniform vec3 triplanar_scale = vec3(1.0, 1.0, 1.0);
uniform vec3 triplanar_offset;
uniform float triplanar_sharpness = 0.5;
varying vec3 triplanar_power_normal;
varying vec3 triplanar_pos;`;
const TRIPLANAR_CORNERS = `triplanar_power_normal = pow(abs(NORMAL), vec3(triplanar_sharpness));
triplanar_power_normal /= dot(triplanar_power_normal, vec3(1.0));
triplanar_pos = VERTEX * triplanar_scale + triplanar_offset;
triplanar_pos *= vec3(1.0, -1.0, 1.0);`;
const TURN = `float __angle = $1;
vec3 __axis = normalize($2);
mat3 __rot_matrix = mat3(
	vec3( cos(__angle)+__axis.x*__axis.x*(1.0 - cos(__angle)), __axis.x*__axis.y*(1.0-cos(__angle))-__axis.z*sin(__angle), __axis.x*__axis.z*(1.0-cos(__angle))+__axis.y*sin(__angle) ),
	vec3( __axis.y*__axis.x*(1.0-cos(__angle))+__axis.z*sin(__angle), cos(__angle)+__axis.y*__axis.y*(1.0-cos(__angle)), __axis.y*__axis.z*(1.0-cos(__angle))-__axis.x*sin(__angle) ),
	vec3( __axis.z*__axis.x*(1.0-cos(__angle))-__axis.y*sin(__angle), __axis.z*__axis.y*(1.0-cos(__angle))+__axis.x*sin(__angle), cos(__angle)+__axis.z*__axis.z*(1.0-cos(__angle)) )
);
@0 = $0 * __rot_matrix;
@1 = mat4(__rot_matrix);`;

/** What comes from outside, for each word of Godot's: first as it is for things, then where a flat screen has another kind. */
const GIVEN = new Map<string, Kind>();
for (const [kind, names] of Object.entries({
	float: 'TIME ROUGHNESS EXPOSURE CLIP_SPACE_FAR POINT_SIZE ALPHA ATTENUATION METALLIC SPECULAR_AMOUNT LIGHT_ENERGY',
	int: 'INSTANCE_ID VERTEX_ID VIEW_INDEX VIEW_MONO_LEFT VIEW_RIGHT', uint: 'CAMERA_VISIBLE_LAYERS',
	bool: 'FRONT_FACING IN_SHADOW_PASS IS_MULTIVIEW OUTPUT_IS_SRGB LIGHT_IS_DIRECTIONAL AT_LIGHT_PASS',
	vec2: 'UV UV2 SCREEN_UV POINT_COORD VIEWPORT_SIZE TEXTURE_PIXEL_SIZE SCREEN_PIXEL_SIZE',
	vec3: 'VERTEX NORMAL TANGENT BINORMAL VIEW EYE_OFFSET CAMERA_DIRECTION_WORLD CAMERA_POSITION_WORLD NODE_POSITION_VIEW NODE_POSITION_WORLD LIGHT_VERTEX ALBEDO BACKLIGHT DIFFUSE_LIGHT SPECULAR_LIGHT LIGHT LIGHT_COLOR LIGHT_DIRECTION LIGHT_POSITION',
	vec4: 'COLOR FRAGCOORD CUSTOM0 CUSTOM1 CUSTOM2 CUSTOM3 INSTANCE_CUSTOM REGION_RECT SPECULAR_SHININESS SHADOW_MODULATE',
	mat4: 'MODEL_MATRIX MODELVIEW_MATRIX VIEW_MATRIX INV_VIEW_MATRIX PROJECTION_MATRIX INV_PROJECTION_MATRIX CANVAS_MATRIX SCREEN_MATRIX',
	sampler2D: 'TEXTURE NORMAL_TEXTURE SPECULAR_SHININESS_TEXTURE'
})) for (const name of names.split(' ')) GIVEN.set(name, kind as Kind);
const FLAT_GIVEN: Record<string, Kind> = { VERTEX: 'vec2', LIGHT: 'vec4', LIGHT_COLOR: 'vec4' };
const OTHER_NAMES: Record<string, string> = { diffuse: 'DIFFUSE_LIGHT', specular: 'SPECULAR_LIGHT', shadow: 'SHADOW_MODULATE' };

/** Where the picture goes, port by port: `NAME:kind`, a number where nothing is said. */
const ends = (words: string): In[] => words.split(' ').map((one) => { const [name, kind] = one.split(':'); return [name, (kind ?? 'float') as Kind]; });
const ENDS: Record<string, In[]> = {
	'spatial vertex': ends('VERTEX:vec3 NORMAL:vec3 TANGENT:vec3 BINORMAL:vec3 UV:vec2 UV2:vec2 COLOR.rgb:vec3 COLOR.a ROUGHNESS POINT_SIZE MODELVIEW_MATRIX:mat4 PROJECTION_MATRIX:mat4'),
	'spatial fragment': ends('ALBEDO:vec3 ALPHA METALLIC ROUGHNESS SPECULAR EMISSION:vec3 AO AO_LIGHT_AFFECT NORMAL:vec3 NORMAL_MAP:vec3 NORMAL_MAP_DEPTH RIM RIM_TINT CLEARCOAT CLEARCOAT_ROUGHNESS ANISOTROPY ANISOTROPY_FLOW:vec2 SSS_STRENGTH BACKLIGHT:vec3 ALPHA_SCISSOR_THRESHOLD ALPHA_HASH_SCALE ALPHA_ANTIALIASING_EDGE ALPHA_TEXTURE_COORDINATE:vec2 DEPTH BENT_NORMAL_MAP:vec3 LIGHT_VERTEX:vec3'),
	'spatial light': ends('DIFFUSE_LIGHT:vec3 SPECULAR_LIGHT:vec3 ALPHA'),
	'canvas_item vertex': ends('VERTEX:vec2 UV:vec2 COLOR.rgb:vec3 COLOR.a POINT_SIZE'),
	'canvas_item fragment': ends('COLOR.rgb:vec3 COLOR.a NORMAL:vec3 NORMAL_MAP:vec3 NORMAL_MAP_DEPTH LIGHT_VERTEX:vec3 SHADOW_VERTEX:vec2'),
	'canvas_item light': ends('LIGHT.rgb:vec3 LIGHT.a SHADOW_MODULATE.rgb:vec3')
};
export const endsOf = (kind: string, stage: string): In[] => ENDS[`${kind} ${stage}`] ?? [];
/** `NORMAL_MAP` for people: `Normal map`. */
export const plainly = (name: string): string => {
	const words = name.replace(/^COLOR\.a$|^LIGHT\.a$/, 'ALPHA').replace(/\.rgb$/, '');
	return /^(UV2?|AO|SSS.*)$/.test(words) ? words : `${words[0]}${words.slice(1).toLowerCase().replace(/_/g, ' ')}`;
};

const MAKERS: Record<string, Maker> = {
	FloatConstant: constant('float', 'Number'), IntConstant: constant('int', 'Whole number'), UIntConstant: constant('uint', 'Whole number'), BooleanConstant: constant('bool', 'Yes or no'),
	Vec2Constant: constant('vec2', 'Vector2'), Vec3Constant: constant('vec3', 'Vector3'), Vec4Constant: constant('vec4', 'Vector4'), ColorConstant: constant('vec4', 'Color'), TransformConstant: constant('mat4', 'Transform'),
	FloatParameter: knob('float', 'Number', (has) => { const hint = whole(has('hint')); return hint ? ` : hint_range(${written(numbers(has('min'))?.[0] ?? 0)}, ${written(numbers(has('max'))?.[0] ?? 1)}${hint === 2 ? `, ${written(numbers(has('step'))?.[0] ?? 0.1)}` : ''})` : ''; }),
	IntParameter: knob('int', 'Whole number', (has) => {
		const hint = whole(has('hint')), names = has('enum_names');
		if (hint === 3) return isMade(names) && names.given.length ? ` : hint_enum(${names.given.map((one) => `"${text(one).replace(/["\\\n]/g, '')}"`).join(', ')})` : '';
		return hint ? ` : hint_range(${whole(has('min'))}, ${whole(has('max'), 100)}${hint === 2 ? `, ${whole(has('step'), 1)}` : ''})` : '';
	}),
	UIntParameter: knob('uint', 'Whole number'), BooleanParameter: knob('bool', 'Yes or no'), Vec2Parameter: knob('vec2', 'Vector2'), Vec3Parameter: knob('vec3', 'Vector3'), Vec4Parameter: knob('vec4', 'Vector4'),
	ColorParameter: knob('vec4', 'Color', () => ' : source_color'), TransformParameter: knob('mat4', 'Transform'),
	Texture2DParameter: pictureKnob('sampler2D'), Texture2DArrayParameter: pictureKnob('sampler2DArray'), Texture3DParameter: pictureKnob('sampler3D'), CubemapParameter: pictureKnob('samplerCube'),
	TextureParameterTriplanar: (has, around) => {
		const name = text(has('parameter_name'));
		around.hang({ place: name, title: name, value: undefined });
		return { title: name || 'Texture', whole: true, ins: [['weights', 'vec3', 'triplanar_power_normal'], ['pos', 'vec3', 'triplanar_pos']], outs: [['color', 'vec4'], ['sampler2D', 'sampler2D']], line: `triplanar_texture(${name}, $0, $1)`, knob: name, strange: !name || around.kind !== 'spatial', before: `uniform sampler2D ${name}${pictureHints(has)};`, once: ['triplanar', TRIPLANAR], corners: TRIPLANAR_CORNERS };
	},
	ParameterRef: (has, around) => {
		const name = text(has('parameter_name')), of = around.knobs.get(name);
		if (!of) return { title: name, ins: [], outs: [['', 'float']], line: '0.0' };
		const made = makeBox(of.type, (one) => of.has.get(one), around);
		return { ...made, title: name };
	},
	Input: (has, { kind }) => {
		const given = text(has('input_name')), name = OTHER_NAMES[given] ?? given.toUpperCase(), flat = kind === 'canvas_item', type = (flat && FLAT_GIVEN[name]) || GIVEN.get(name);
		return { title: type ? name : given === '[None]' || !given ? 'Input' : given, whole: true, ins: [], outs: [['', type ?? 'float']], line: type ? name : '0.0', strange: !type && !!given && given !== '[None]' };
	},
	FloatFunc: (has) => { const { title, line } = pick(FLOAT_FUNCTIONS, whole(has('function'), 13)); return { title, line, ins: [['', 'float', [0]]], outs: [['', 'float']] }; },
	FloatOp: (has) => { const { title, line } = pick(FLOAT_OPS, whole(has('operator'))); return { title, line, ins: [['a', 'float', [0]], ['b', 'float', [0]]], outs: [['', 'float']] }; },
	IntFunc: (has) => { const { title, line } = pick(table('Abs|Negate:-($0)|Sign|Bitwise NOT:~($0)'), whole(has('function'), 2)); return { title, line, ins: [['', 'int', [0]]], outs: [['', 'int']] }; },
	UIntFunc: (has) => { const { title, line } = pick(table('Negate:-($0)|Bitwise NOT:~($0)'), whole(has('function'))); return { title, line, ins: [['', 'uint', [0]]], outs: [['', 'uint']] }; },
	IntOp: (has) => { const { title, line } = pick(WHOLE_OPS, whole(has('operator'))); return { title, line, ins: [['a', 'int', [0]], ['b', 'int', [0]]], outs: [['', 'int']] }; },
	UIntOp: (has) => { const { title, line } = pick(WHOLE_OPS, whole(has('operator'))); return { title, line, ins: [['a', 'uint', [0]], ['b', 'uint', [0]]], outs: [['', 'uint']] }; },
	VectorFunc: (has) => { const kind = pick(VECTORS, whole(has('op_type'), 1)), { title, line } = pick(VECTOR_FUNCTIONS, whole(has('function'))); return { title, line: line.replaceAll('K(', `${kind}(`), ins: [['', kind, [0]]], outs: [['', kind]] }; },
	VectorOp: (has) => {
		const kind = pick(VECTORS, whole(has('op_type'), 1)), { title, line } = pick(VECTOR_OPS, whole(has('operator')));
		// Only three directions have one that stands on two of them.
		return { title, line: title === 'Cross' && kind !== 'vec3' ? `${kind}(0.0)` : line, ins: [['a', kind, [0]], ['b', kind, [0]]], outs: [['', kind]] };
	},
	ColorFunc: (has) => { const { title, block } = pick(COLOR_FUNCTIONS, whole(has('function'))); return { title, block: `{\nvec3 c = $0;\n${block}\n}`, ins: [['', 'vec3', [0]]], outs: [['', 'vec3']] }; },
	ColorOp: (has) => ({ ...pick(BLENDS, whole(has('operator'))), ins: [['a', 'vec3', [0]], ['b', 'vec3', [0]]], outs: [['', 'vec3']] }),
	TransformFunc: (has) => { const { title, line } = pick(table('Inverse|Transpose'), whole(has('function'))); return { title, line, ins: [['', 'mat4', []]], outs: [['', 'mat4']] }; },
	TransformOp: (has) => { const { title, line } = pick(MATRIX_OPS, whole(has('operator'))); return { title, line, ins: [['a', 'mat4', []], ['b', 'mat4', []]], outs: [['', 'mat4']] }; },
	TransformVecMult: (has) => { const { title, line } = pick(MATRIX_VECTOR, whole(has('operator'))); return { title, line, ins: [['a', 'mat4', []], ['b', 'vec3', [0]]], outs: [['', 'vec3']] }; },
	TransformCompose: () => ({ title: 'Compose', ins: [['x', 'vec3', [0]], ['y', 'vec3', [0]], ['z', 'vec3', [0]], ['origin', 'vec3', [0]]], outs: [['', 'mat4']], line: 'mat4(vec4($0, 0.0), vec4($1, 0.0), vec4($2, 0.0), vec4($3, 1.0))' }),
	TransformDecompose: () => ({ title: 'Decompose', whole: true, ins: [['', 'mat4', []]], outs: [['x', 'vec3'], ['y', 'vec3'], ['z', 'vec3'], ['origin', 'vec3']], block: [0, 1, 2, 3].map((n) => `@${n} = $0[${n}].xyz;`).join('\n') }),
	VectorCompose: (has) => { const kind = pick(VECTORS, whole(has('op_type'), 1)), ins = ['x', 'y', 'z', 'w'].slice(0, SIZES[kind]); return { title: 'Compose', ins: ins.map((name) => [name, 'float', [0]]), outs: [['', kind]], line: `${kind}(${ins.map((_, n) => `$${n}`).join(', ')})` }; },
	VectorDecompose: (has) => { const kind = pick(VECTORS, whole(has('op_type'), 1)), outs = ['x', 'y', 'z', 'w'].slice(0, SIZES[kind]); return { title: 'Decompose', ins: [['', kind, [0]]], outs: outs.map((name) => [name, 'float']), block: outs.map((name, n) => `@${n} = $0.${name};`).join('\n') }; },
	Determinant: () => ({ title: 'Determinant', ins: [['', 'mat4', []]], outs: [['', 'float']], line: 'determinant($0)' }),
	OuterProduct: () => ({ title: 'Outer product', ins: [['c', 'vec3', [0]], ['r', 'vec3', [0]]], outs: [['', 'mat4']], line: 'outerProduct(vec4($0, 0.0), vec4($1, 0.0))' }),
	DotProduct: () => ({ title: 'Dot', ins: [['a', 'vec3', [0]], ['b', 'vec3', [0]]], outs: [['', 'float']], line: 'dot($0, $1)' }),
	VectorLen: vectors('Length', 'length($0)', [''], 1, 'float'),
	VectorDistance: vectors('Distance', 'distance($0, $1)', ['a', 'b'], 1, 'float'),
	FaceForward: vectors('Face forward', 'faceforward($0, $1, $2)', ['N', 'I', 'Nref'], 1),
	VectorRefract: (has) => { const kind = pick(VECTORS, whole(has('op_type'), 1)); return { title: 'Refract', ins: [['I', kind, [0]], ['N', kind, [0]], ['eta', 'float', [0]]], outs: [['', kind]], line: 'refract($0, $1, $2)' }; },
	Mix: mixed('Mix', 'mix($0, $1, $2)', [['a', 0, false], ['b', 1, false], ['weight', 0.5, true]]),
	SmoothStep: mixed('Smoothstep', 'smoothstep($0, $1, $2)', [['edge0', 0, true], ['edge1', 1, true], ['x', 0.5, false]]),
	Step: mixed('Step', 'step($0, $1)', [['edge', 0, true], ['x', 0, false]]),
	Remap: (has) => {
		const [kind, other] = pick(MIXED, whole(has('op_type'))), one = (from: string) => (kind === other ? from : `${kind}(${from})`);
		return { title: 'Remap', ins: [['value', kind, [0]], ['input min', other, [0]], ['input max', other, [1]], ['output min', other, [0]], ['output max', other, [1]]], outs: [['', kind]], block: `{\n${kind} __input_range = ${one('$2 - $1')};\n${kind} __output_range = ${one('$4 - $3')};\n@0 = ${one('$3')} + __output_range * (($0 - ${one('$1')}) / __input_range);\n}` };
	},
	MultiplyAdd: (has) => { const kind = pick<Kind>(['float', ...VECTORS], whole(has('op_type'))); return { title: 'Multiply and add', ins: [['a', kind, [0]], ['b', kind, [1]], ['c', kind, [0]]], outs: [['', kind]], line: '($0 * $1) + $2' }; },
	Clamp: (has) => { const kind = pick<Kind>(['float', 'int', 'uint', ...VECTORS], whole(has('op_type'))); return { title: 'Clamp', ins: [['', kind, [0]], ['min', kind, [0]], ['max', kind, [1]]], outs: [['', kind]], line: 'clamp($0, $1, $2)' }; },
	DerivativeFunc: (has) => {
		const kind = pick<Kind>(['float', ...VECTORS], whole(has('op_type'))), { title, line } = pick(table('fwidth:fwidth($0)|dFdx:dFdx($0)|dFdy:dFdy($0)'), whole(has('function')));
		return { title, line, ins: [['', kind, [0]]], outs: [['', kind]] };
	},
	Is: (has) => { const { title, line } = pick(table('Is infinite:isinf($0)|Is no number:isnan($0)'), whole(has('function'))); return { title, line, ins: [['', 'float', [0]]], outs: [['', 'bool']] }; },
	Compare: (has) => {
		const kind = pick<Kind>(['float', 'int', 'uint', ...VECTORS, 'bool', 'mat4'], whole(has('type'))), way = whole(has('function')), sign = pick(['==', '!=', '>', '>=', '<', '<='], way), any = whole(has('condition')) === 1 ? 'any' : 'all';
		const close = `abs($0 - $1)`, vector = VECTORS.includes(kind), name = pick(['equal', 'notEqual', 'greaterThan', 'greaterThanEqual', 'lessThan', 'lessThanEqual'], way);
		const line = kind === 'float' ? (way === 0 ? `(${close} < $2)` : way === 1 ? `!(${close} < $2)` : `$0 ${sign} $1`) : vector ? `${any}(${name}($0, $1))` : way > 1 && (kind === 'bool' || kind === 'mat4') ? 'false' : `$0 ${sign} $1`;
		const start = kind === 'mat4' ? [] : [0], ins: In[] = [['a', kind, start], ['b', kind, start]];
		if ((kind === 'float' || vector)) ins.push(['tolerance', 'float', [1e-5]]);
		return { title: `a ${sign} b`, ins, outs: [['', 'bool']], line };
	},
	Switch: (has) => {
		const kind = pick<Kind>(['float', 'int', 'uint', ...VECTORS, 'bool', 'mat4'], whole(has('op_type')));
		return { title: 'Switch', whole: true, ins: [['', 'bool', [0]], ['true', kind, kind === 'mat4' ? [] : [1]], ['false', kind, kind === 'mat4' ? [] : [0]]], outs: [['', kind]], block: /^(float|vec)/.test(kind) ? '@0 = mix($2, $1, float($0));' : 'if ($0) { @0 = $1; } else { @0 = $2; }' };
	},
	If: () => ({ title: 'If', ins: [['a', 'float', [0]], ['b', 'float', [0]], ['tolerance', 'float', [1e-5]], ['a == b', 'vec3', [0]], ['a > b', 'vec3', [0]], ['a < b', 'vec3', [0]]], outs: [['', 'vec3']], block: 'if(abs($0 - $1) < $2)\n{\n@0 = $3;\n}\nelse if($0 < $1)\n{\n@0 = $5;\n}\nelse\n{\n@0 = $4;\n}' }),
	Fresnel: (_has, { kind, stage }) => ({ title: 'Fresnel', ins: [['normal', 'vec3', 'NORMAL'], ['view', 'vec3', kind === 'spatial' && stage !== 'vertex' ? 'VIEW' : 'vec3(0.0)'], ['invert', 'bool', [0]], ['power', 'float', [1]]], outs: [['', 'float']], line: '$2 ? (pow(clamp(dot($0, $1), 0.0, 1.0), $3)) : (pow(1.0 - clamp(dot($0, $1), 0.0, 1.0), $3))' }),
	UVFunc: (has) => { const scale = whole(has('function')) === 1; return { title: scale ? 'UV scaling' : 'UV panning', ins: [['uv', 'vec2', 'UV'], ['scale', 'vec2', [1]], [scale ? 'pivot' : 'offset', 'vec2', [0]]], outs: [['uv', 'vec2']], line: scale ? '($0 - $2) * $1 + $2' : '$2 * $1 + $0' }; },
	UVPolarCoord: (_has, { kind }) => ({ title: 'UV polar coord', ins: [['uv', 'vec2', 'UV'], ['center', 'vec2', [0.5]], ['scale', 'float', [1]], ['repeat', 'float', [1]]], outs: [['uv', 'vec2']], block: `{\nvec2 __dir = $0 - $1;\nfloat __radius = length(__dir) * 2.0;\nfloat __angle = atan(__dir.y, __dir.x) * 1.0 / (PI * 2.0);\n@0 = ${kind === 'canvas_item' ? 'mod(vec2(__radius * $2, __angle * $3), 1.0)' : 'vec2(__radius * $2, __angle * $3)'};\n}` }),
	RotationByAxis: () => ({ title: 'Rotation by axis', whole: true, ins: [['input', 'vec3', [0]], ['angle', 'float', [0]], ['axis', 'vec3', [0]]], outs: [['output', 'vec3'], ['rotationMat', 'mat4']], block: `{\n${TURN}\n}` }),
	RandomRange: () => ({ title: 'Random range', ins: [['seed', 'vec3', [1]], ['min', 'float', [0]], ['max', 'float', [1]]], outs: [['value', 'float']], line: 'mix($1, $2, hash_noise_range($0).x)', once: ['noise', NOISE] }),
	DistanceFade: () => ({ title: 'Distance fade', ins: [['min', 'float', [0]], ['max', 'float', [10]]], outs: [['amount', 'float']], line: 'clamp(smoothstep($0, $1, length(VERTEX)), 0.0, 1.0)' }),
	ProximityFade: (_has, { stage, number }) => { const place = `depth_tex_${short(stage)}_${number}`; return { title: 'Proximity fade', ins: [['distance', 'float', [1]]], outs: [['fade', 'float']], before: `uniform sampler2D ${place} : ${BEHIND};`, block: `{\nfloat __depth_tex = texture(${place}, SCREEN_UV).r;\nvec4 __depth_world_pos = INV_PROJECTION_MATRIX * vec4(SCREEN_UV * 2.0 - 1.0, __depth_tex, 1.0);\n__depth_world_pos.xyz /= __depth_world_pos.w;\n@0 = clamp(1.0 - smoothstep(__depth_world_pos.z + $0, __depth_world_pos.z, VERTEX.z), 0.0, 1.0);\n}` }; },
	LinearSceneDepth: (_has, { stage, number }) => { const place = `depth_tex_${short(stage)}_${number}`; return { title: 'Linear scene depth', ins: [], outs: [['linear depth', 'float']], before: `uniform sampler2D ${place} : ${BEHIND};`, block: `{\nfloat __log_depth = textureLod(${place}, SCREEN_UV, 0.0).x;\nvec4 __depth_view = INV_PROJECTION_MATRIX * vec4(SCREEN_UV * 2.0 - 1.0, __log_depth, 1.0);\n__depth_view.xyz /= __depth_view.w;\n@0 = -__depth_view.z;\n}` }; },
	WorldPositionFromDepth: (_has, { stage, number }) => { const place = `depth_tex_${short(stage)}_${number}`; return { title: 'World position from depth', ins: [['screen UV', 'vec2', 'SCREEN_UV']], outs: [['world position', 'vec3']], before: `uniform sampler2D ${place} : ${BEHIND}, repeat_disable, filter_nearest;`, block: `{\nfloat __log_depth = textureLod(${place}, $0, 0.0).x;\nvec4 __ndc = vec4($0 * 2.0 - 1.0, __log_depth, 1.0);\nvec4 __position_world = INV_VIEW_MATRIX * INV_PROJECTION_MATRIX * __ndc;\n__position_world.xyz /= __position_world.w;\n@0 = __position_world.xyz;\n}` }; },
	ScreenNormalWorldSpace: (_has, { stage, number }) => { const place = `normal_rough_tex_${short(stage)}_${number}`; return { title: 'Screen normal', ins: [['screen UV', 'vec2', 'SCREEN_UV']], outs: [['screen normal', 'vec3']], before: `uniform sampler2D ${place} : ${ROUGH}, repeat_disable, filter_nearest;`, block: `{\nvec3 __normals = textureLod(${place}, $0, 0.0).xyz;\n__normals = __normals * 2.0 - 1.0;\n@0 = mat3(INV_VIEW_MATRIX) * __normals;\n}` }; },
	Reroute: (has) => { const kind = pick(KINDS, whole(has('port_type'))); return { title: '', whole: true, ins: [['', kind, kind === 'mat4' ? [] : [0]]], outs: [['', kind]], line: '$0' }; },
	Texture: (has, around) => {
		const source = whole(has('source')), at = `${short(around.stage)}_${around.number}`, flat = around.kind === 'canvas_item' && around.stage !== 'vertex';
		const box = (title: string, before: string | undefined, rest: Partial<Box>): Box => ({ title, before, ins: [['uv', 'vec2', source === 1 ? 'SCREEN_UV' : 'UV'], ['lod', 'float'], ['sampler2D', 'sampler2D']], outs: [['color', 'vec4']], ...rest });
		if (source === 1) return box('Screen texture', `uniform sampler2D screen_tex_${at} : hint_screen_texture;`, { block: (given) => `@0 = ${read(`screen_tex_${at}`, given)};` });
		if (source === 2) return box('TEXTURE', undefined, { block: (given) => `@0 = ${flat ? read('TEXTURE', given) : 'vec4(0.0)'};` });
		if (source === 3) return box('NORMAL_TEXTURE', undefined, { block: (given) => `@0 = ${flat ? read('NORMAL_TEXTURE', given) : 'vec4(0.0)'};` });
		if (source === 4) return box('Depth', `uniform sampler2D depth_tex_${at} : ${BEHIND};`, { block: (given) => `{\nfloat _depth = ${read(`depth_tex_${at}`, given)}.r;\n@0 = vec4(_depth, _depth, _depth, 1.0);\n}` });
		if (source === 5) return box('Texture', undefined, { block: handed });
		if (source === 6) return box('Normal', `uniform sampler2D normal_roughness_tex_${at} : ${ROUGH};`, { block: (given) => `{\nvec3 _normal = ${read(`normal_roughness_tex_${at}`, given)}.rgb;\n@0 = vec4(_normal, 1.0);\n}` });
		if (source === 7) return box('Roughness', `uniform sampler2D roughness_tex_${at} : ${ROUGH};`, { block: (given) => `{\nfloat _roughness = ${read(`roughness_tex_${at}`, given)}.r;\n@0 = vec4(_roughness, _roughness, _roughness, 1.0);\n}` });
		const place = `tex_${at}`, title = fromHere(has('texture'), around.tres) ?? 'Texture';
		around.hang({ place, title, value: has('texture') });
		return box(title, `uniform sampler2D ${place}${hints(['', 'source_color', 'hint_normal'][whole(has('texture_type'))])};`, { line: (given) => read(place, given), knob: place });
	},
	CurveTexture: (has, around) => { const place = `curve_${short(around.stage)}_${around.number}`; around.hang({ place, title: 'Curve', value: has('texture') }); return { title: 'Curve', ins: [['', 'float', [0]]], outs: [['', 'float']], line: `texture(${place}, vec2($0)).r`, before: `uniform sampler2D ${place} : repeat_disable;`, knob: place }; },
	CurveXYZTexture: (has, around) => { const place = `curve3d_${short(around.stage)}_${around.number}`; around.hang({ place, title: 'CurveXYZ', value: has('texture') }); return { title: 'CurveXYZ', ins: [['', 'float', [0]]], outs: [['', 'vec3']], line: `texture(${place}, vec2($0)).rgb`, before: `uniform sampler2D ${place};`, knob: place }; },
	Cubemap: stacked('Cubemap', 'samplerCube', 'cube', 'cube_map'), Texture2DArray: stacked('Texture2DArray', 'sampler2DArray', 'tex3d', 'texture_array'), Texture3D: stacked('Texture3D', 'sampler3D', 'tex3d', 'texture'),
	Billboard: (has) => {
		const sort = whole(has('billboard_type'), 1), keep = has('keep_scale') === true, tall = sort === 2, size = (n: number) => `length(MODEL_MATRIX[${n}].xyz)`;
		const sides = tall ? 'INV_VIEW_MATRIX[0], MODEL_MATRIX[1], vec4(normalize(cross(INV_VIEW_MATRIX[0].xyz, MODEL_MATRIX[1].xyz)), 0.0)' : 'INV_VIEW_MATRIX[0], INV_VIEW_MATRIX[1], INV_VIEW_MATRIX[2]';
		const scaled = keep ? [size(0), tall ? '1.0' : size(1), size(2)] : tall ? ['1.0', `1.0 / ${size(1)}`, '1.0'] : null;
		return { title: 'Billboard', ins: [], outs: [['model view matrix', 'mat4']], strange: sort > 2, block: sort === 0 ? '@0 = MODELVIEW_MATRIX;' : `{\nmat4 __mvm = VIEW_MATRIX * mat4(${sides}, MODEL_MATRIX[3]);\n${scaled ? `__mvm = __mvm * mat4(vec4(${scaled[0]}, 0.0, 0.0, 0.0), vec4(0.0, ${scaled[1]}, 0.0, 0.0), vec4(0.0, 0.0, ${scaled[2]}, 0.0), vec4(0.0, 0.0, 0.0, 1.0));\n` : ''}@0 = __mvm;\n}` };
	},
	VaryingSetter: (has, { travels }) => { const name = text(has('varying_name')), kind = travels.get(name); return { title: name, ins: [['', kind ?? 'float', kind === 'mat4' ? [] : [0]]], outs: [], sets: !!kind, block: kind ? `var_${name} = $0;` : '' }; },
	VaryingGetter: (has, { travels }) => { const name = text(has('varying_name')), kind = travels.get(name); return { title: name, whole: true, ins: [], outs: [['', kind ?? 'float']], line: kind ? `var_${name}` : '0.0' }; },
	GlobalExpression: (has, { own }) => ({ title: 'Global expression', ins: [], outs: [], words: text(own('expression') ?? has('expression')) }),
	Expression: (has, { own }) => {
		const ports = (name: string): [string, Kind][] => text(own(name) ?? has(name)).split(';').filter(Boolean).map((one) => { const [, kind, called] = one.split(','); return [called ?? '', pick(KINDS, Number(kind))]; });
		return { title: 'Expression', whole: true, ins: ports('input_ports').map(([name, kind]) => [name, kind, kind === 'mat4' ? [] : [0]]), outs: ports('output_ports'), words: text(own('expression') ?? has('expression')) };
	}
};
/** What can be played is in the list; of everything else it is known what it's called. */
export const isKnown = (type: string): boolean => Object.hasOwn(MAKERS, type.replace('VisualShaderNode', ''));

export function makeBox(type: string, has: (name: string) => Value | undefined, around: Around): Box {
	const name = type.replace('VisualShaderNode', ''), maker = Object.hasOwn(MAKERS, name) ? MAKERS[name] : null;
	if (maker) return maker(has, around);
	// Somebody's own box is a file of their project. Its name says what it is.
	const script = fileOf(around.tres, has('script')) ?? '', group = pieceOf(around.tres, has('group'));
	const called = script ? lastName(script).replace(/\.\w+$/, '').replace(/_/g, ' ') : text(group?.has.get('group_name')) || name.replace(/(?<=[a-z\d])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/g, ' ');
	return { title: called, ins: [], outs: [], strange: true };
}
