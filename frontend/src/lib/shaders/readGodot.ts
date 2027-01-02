/**
 * Godot's shader language, for things on a flat screen (`shader_type canvas_item`), as two programs that a
 * browser draws. Its words for the place on the picture, the colour and the time become names of our own;
 * every line stays the line that it was, so a mistake is told where it is in the file.
 */
import { counts, onlyLines, partsOf, sizeOf, tokensOf, Unbalanced, valueOf, type Part, type Token } from './tokens';
import { EITHER_WAY, floatPlaces, wholeNames, wholeNumbers } from './wholeNumbers';
import { lineCount, roundStep, safeName, type Given, type Knob, type OwnPicture, type Reading, type ShaderPlan } from './plan';

/** What Godot knows by itself. Each becomes `wabi_…`. */
const BUILT_IN = new Set(
	('TIME PI TAU E UV COLOR VERTEX TEXTURE TEXTURE_PIXEL_SIZE SCREEN_UV SCREEN_PIXEL_SIZE SCREEN_TEXTURE FRAGCOORD POINT_COORD POINT_SIZE NORMAL NORMAL_MAP NORMAL_MAP_DEPTH NORMAL_TEXTURE ' +
	'SPECULAR_SHININESS SPECULAR_SHININESS_TEXTURE SHADOW_VERTEX LIGHT_VERTEX REGION_RECT AT_LIGHT_PASS MODEL_MATRIX CANVAS_MATRIX SCREEN_MATRIX WORLD_MATRIX EXTRA_MATRIX VERTEX_ID INSTANCE_ID INSTANCE_CUSTOM CUSTOM0 CUSTOM1').split(' ')
);
const PRECISION = new Set(['lowp', 'mediump', 'highp']);
const WAYS = new Set(['flat', 'smooth']);

const SHARED = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler3D;
precision highp samplerCube;
precision highp sampler2DArray;
#define fma(a, b, c) ((a) * (b) + (c))
#define dFdxCoarse dFdx
#define dFdxFine dFdx
#define dFdyCoarse dFdy
#define dFdyFine dFdy
const float wabi_PI = 3.14159265358979;
const float wabi_TAU = 6.28318530717959;
const float wabi_E = 2.71828182845905;
uniform float wabi_TIME;
uniform vec2 wabi_size;
uniform vec2 wabi_TEXTURE_PIXEL_SIZE;
uniform sampler2D wabi_TEXTURE;
uniform sampler2D wabi_SCREEN_TEXTURE;
uniform sampler2D wabi_NORMAL_TEXTURE;
uniform sampler2D wabi_SPECULAR_SHININESS_TEXTURE;
vec2 wabi_UV;
vec4 wabi_COLOR;
vec2 wabi_VERTEX;
const bool wabi_AT_LIGHT_PASS = false;
`;
const FRAGMENT = `${SHARED}in vec2 wabi_to_UV;
in vec4 wabi_to_COLOR;
in vec2 wabi_to_VERTEX;
out vec4 wabi_out;
vec2 wabi_SCREEN_UV;
vec2 wabi_SCREEN_PIXEL_SIZE;
vec4 wabi_FRAGCOORD;
vec2 wabi_POINT_COORD;
vec3 wabi_NORMAL = vec3(0.0, 0.0, 1.0);
vec3 wabi_NORMAL_MAP;
float wabi_NORMAL_MAP_DEPTH = 1.0;
vec4 wabi_SPECULAR_SHININESS = vec4(1.0);
vec2 wabi_SHADOW_VERTEX;
vec3 wabi_LIGHT_VERTEX;
const vec4 wabi_REGION_RECT = vec4(0.0, 0.0, 1.0, 1.0);
`;
const VERTEX = `${SHARED}in vec2 wabi_corner;
uniform vec2 wabi_field;
uniform float wabi_room;
out vec2 wabi_to_UV;
out vec4 wabi_to_COLOR;
out vec2 wabi_to_VERTEX;
float wabi_POINT_SIZE = 1.0;
mat4 wabi_MODEL_MATRIX = mat4(1.0);
const mat4 wabi_CANVAS_MATRIX = mat4(1.0);
const mat4 wabi_SCREEN_MATRIX = mat4(1.0);
const vec4 wabi_INSTANCE_CUSTOM = vec4(0.0);
const vec4 wabi_CUSTOM0 = vec4(0.0);
const vec4 wabi_CUSTOM1 = vec4(0.0);
const int wabi_INSTANCE_ID = 0;
int wabi_VERTEX_ID;
`;

type Known = ReadonlyMap<string, number[]>;
/** `const float MOST = 5.0;` and `#define MOST 5.0`: a range or a start may name them. */
function numbersOf(parts: Part[], tokens: Token[]): Known {
	const known = new Map<string, number[]>();
	for (const token of tokens) {
		const given = token.kind === 'order' ? /^#\s*define\s+([A-Za-z_]\w*)[ \t]+(\S.*)$/.exec(token.text) : null;
		const value = given && valueOf(tokensOf(given[2]), known);
		// No longer than a matrix: one that holds two of the last one, over and over, would fill the memory.
		if (value && value.length <= 16) known.set(given![1], value);
	}
	for (const { said } of parts) {
		if (said[0]?.text !== 'const') continue;
		const at = said.findIndex(({ text }) => text === '='), value = at > 1 && !said.some(({ text }) => text === ',' || text === '[') ? valueOf(said.slice(at + 1, -1), known) : null;
		if (value && value.length <= 16) known.set(said[at - 1].text, value);
	}
	return known;
}

interface Uniform { name: string; type: string; array: boolean; length?: number; hints: { word: string; given: Token[] }[]; start: Token[] | null }

/** `uniform float speed : hint_range(0.0, 5.0) = 1.0;`, in its pieces. */
function uniformOf(said: Token[], known: Known): Uniform | null {
	let at = 0;
	while (said[at] && said[at].text !== 'uniform') at += 1;
	at += 1;
	while (PRECISION.has(said[at]?.text) || WAYS.has(said[at]?.text)) at += 1;
	const type = said[at++]?.text;
	let array = false, length: number | undefined;
	const brackets = () => {
		if (said[at]?.text !== '[') return;
		array = true;
		const from = ++at;
		while (said[at] && said[at].text !== ']') at += 1;
		length = valueOf(said.slice(from, at), known)?.[0];
		at += 1;
	};
	brackets();
	const name = said[at]?.kind === 'word' ? said[at++].text : undefined;
	if (!type || !name) return null;
	brackets();
	const hints: Uniform['hints'] = [];
	if (said[at]?.text === ':') {
		do {
			const word = said[++at]?.text ?? '';
			const given: Token[] = [];
			if (said[++at]?.text === '(') {
				for (let deep = 1; said[++at]; ) {
					if (said[at].text === '(') deep += 1;
					else if (said[at].text === ')' && --deep === 0) break;
					given.push(said[at]);
				}
				at += 1;
			}
			hints.push({ word, given });
		} while (said[at]?.text === ',');
	}
	const start = said[at]?.text === '=' ? said.slice(at + 1, said.at(-1)?.text === ';' ? -1 : undefined) : null;
	return { name, type, array, length, hints, start };
}

/** What stands between the commas. */
function pieces(given: Token[]): Token[][] {
	const out: Token[][] = [[]];
	for (const token of given) if (token.text === ',') out.push([]); else out.at(-1)!.push(token);
	return out;
}

const filled = (value: number[] | null, size: number): number[] => Array.from({ length: size }, (_, n) => value?.[value.length === 1 ? 0 : n] ?? 0);

/** A range for a number that names none: its start lies well inside it. */
export function openRange(start: number[], whole: boolean): { min: number; max: number; step: number } {
	const most = Math.max(...start.map(Math.abs), whole ? 5 : 0.5) * 2;
	return { min: start.some((n) => n < 0) ? -most : 0, max: most, step: whole ? 1 : roundStep(most) };
}

/** The choices of `hint_enum("Calm", "Wild:5")`, whose words are texts with quotes. */
function choicesOf(text: string): { value: number; label: string }[] {
	let next = 0;
	return [...text.matchAll(/"([^"]*)"/g)].map(([, words]) => {
		const numbered = /^(.*):(-?\d+)$/.exec(words);
		const value = numbered ? Number(numbered[2]) : next;
		next = value + 1;
		return { value, label: numbered?.[1] ?? words };
	});
}

function knobOf(one: Uniform, written: string, known: Known): Knob | null {
	const size = sizeOf(one.type), hint = (...words: string[]) => one.hints.find(({ word }) => words.includes(word));
	if (one.type === 'sampler2D') {
		const own: OwnPicture = hint('hint_default_white', 'hint_white', 'hint_albedo') ? 'white' : hint('hint_default_black', 'hint_black', 'hint_black_albedo') ? 'black'
			: hint('hint_default_transparent', 'hint_transparent') ? 'clear' : hint('hint_normal', 'hint_roughness_normal') ? 'flat' : 'noise';
		return { kind: 'picture', name: one.name, own, clamp: !!hint('repeat_disable'), sharp: one.hints.some(({ word }) => word.startsWith('filter_nearest')) };
	}
	if (!size || size > 4) return null;
	const start = filled(one.start && valueOf(one.start, known), size), type = one.type;
	if (type === 'bool') return { kind: 'switch', name: one.name, type, start };
	if (type.startsWith('bvec')) return null;
	if (size >= 3 && type.startsWith('vec') && hint('source_color', 'hint_color')) return { kind: 'color', name: one.name, type, parts: size as 3 | 4, start };
	const whole = !/^(float|vec\d)$/.test(type), range = hint('hint_range');
	if (hint('hint_enum')) {
		const options = choicesOf(written);
		if (options.length) return { kind: 'choice', name: one.name, type, options, start };
	}
	const [min, max, step] = range ? pieces(range.given).map((piece) => valueOf(piece, known)?.[0]) : [];
	if (min !== undefined && max !== undefined && max > min)
		return { kind: 'number', name: one.name, type, parts: size as 1 | 2 | 3 | 4, whole, min, max, step: step && step > 0 ? step : whole ? 1 : roundStep(max - min), start };
	return { kind: 'number', name: one.name, type, parts: size as 1 | 2 | 3 | 4, whole, ...openRange(start, whole), start };
}

/** `= { 1.0, 2.0 }` as the browser writes it: `= float[](1.0, 2.0)`. */
function listsWritten(tokens: Token[], word: (token: Token) => string): string {
	const ends: string[] = [];
	let out = '', said: Token[] = [];
	for (const token of tokens) {
		let text = word(token);
		if (token.text === '{') {
			const list = said.at(-1)?.text === '=';
			if (list) {
				const from = said.findLastIndex(({ text: sign }) => sign === ';' || sign === '{' || sign === '}' || sign === '(') + 1;
				const type = said.slice(from).find(({ kind, text: one }) => kind === 'word' && one !== 'const' && !PRECISION.has(one));
				text = `${type ? word(type) : 'float'}[](`;
			}
			ends.push(list ? ')' : '}');
		} else if (token.text === '}') text = ends.pop() ?? '}';
		if (counts(token)) said.push(token);
		if (said.length > 4000) said = said.slice(-200);
		out += text;
	}
	return out;
}

/** Whether it starts from the colour that is there, the one of a picture, before it puts its own. */
function readsColor(part: Part | undefined): boolean {
	const said = part?.said ?? [];
	for (let at = 0; at < said.length; at++) {
		if (said[at].text !== 'COLOR') continue;
		const swizzle = said[at + 1]?.text === '.' ? said[at + 2]?.text : '', next = said[at + (swizzle ? 3 : 1)]?.text;
		const put = next === '=' && said[at + (swizzle ? 4 : 2)]?.text !== '=';
		if (!put) { if (swizzle !== 'a') return true; continue; }
		// What it puts there may be made of what was there.
		while (said[++at] && said[at].text !== ';') if (said[at].text === 'COLOR' && !(said[at + 1]?.text === '.' && said[at + 2]?.text === 'a')) return true;
		if (swizzle !== 'a') return false;
	}
	return false;
}

export function readGodot(text: string): Reading {
	const tokens = tokensOf(text);
	let parts: Part[];
	try { parts = partsOf(tokens); } catch (wrong) {
		return { trouble: wrong instanceof Unbalanced ? { why: 'bracket', line: wrong.line, word: wrong.sign } : { why: 'unreadable' } };
	}
	const include = tokens.find((token) => token.kind === 'order' && /^#\s*include\b/.test(token.text));
	if (include) return { trouble: { why: 'other_file', line: include.line } };
	const kind = parts.find((part) => part.said[0]?.text === 'shader_type')?.said[1];
	if (kind?.text === 'spatial') return { trouble: { why: 'three_d', line: kind.line } };
	if (kind?.text !== 'canvas_item') return { trouble: { why: 'other_kind', line: kind?.line, word: kind?.text } };

	// Somebody's own PI is theirs.
	const theirs = new Set([...text.matchAll(/(?:#define|float)\s+(PI|TAU|E|TIME)\b/g)].map(([, name]) => name));
	const named = (word: string) => (BUILT_IN.has(word) && !theirs.has(word) ? `wabi_${word}` : safeName(word));
	const stages = new Set(['vertex', 'fragment', 'light']);
	const functions = new Map<string, Part[]>();
	for (const part of parts) if (part.kind === 'function' && part.name) functions.set(part.name, [...(functions.get(part.name) ?? []), part]);
	const places = floatPlaces(functions), names = wholeNames(tokens), whole = wholeNumbers(tokens, places, names);
	/** What an order says, in words of its own: a macro calls functions as well. */
	const orders = new Map<Token, Token[]>();
	for (const token of tokens) {
		if (token.kind !== 'order') continue;
		const said = tokensOf(token.text.replace(/^#\s*/, '')), more = wholeNumbers(said, places, names);
		for (const way of ['from', 'to', 'calls'] as const) for (const one of more[way]) whole[way].add(one);
		whole.either ||= more.either;
		orders.set(token, said);
	}
	/** A word of the file as the program has it. What stands behind a dot is a part of something, such as `.rgb`. */
	const word = (token: Token): string => `${whole.from.has(token) ? 'float(' : ''}${plainWord(token)}${whole.to.has(token) ? ')' : ''}`;
	const plainWord = (token: Token): string => {
		if (token.kind === 'word') return stages.has(token.text) || (whole.either && whole.calls.has(token)) ? `wabi_${token.text}` : named(token.text);
		const said = orders.get(token);
		if (said) return `#${said.map((one, at) => (at ? word(one) : one.text)).join('')}`;
		return token.text;
	};

	const known = numbersOf(parts, tokens);
	const knobs: Knob[] = [], given: Given[] = [], behind: string[] = [], programName: Record<string, string> = Object.create(null);
	const varyings: { type: string; name: string; flat: boolean; array: string }[] = [];
	/** What each part is in the text of both programs: a function only where it is used. */
	const written = new Map<Part, { vertex: string; fragment: string }>();
	for (const part of parts) {
		const own = part.tokens.map((token) => token.text).join('');
		const first = part.said[0]?.text, has = (one: string) => part.said.some((token) => token.text === one);
		const blank = { vertex: onlyLines(own), fragment: onlyLines(own) };
		if (first === 'shader_type' || first === 'render_mode' || first === 'group_uniforms' || first === 'stencil_mode') { written.set(part, blank); continue; }
		if (part.kind === 'function') continue;
		if (has('uniform') && (first === 'uniform' || first === 'global' || first === 'instance')) {
			const one = uniformOf(part.said, known);
			if (!one) return { trouble: { why: 'unreadable', line: part.said[0].line } };
			const name = named(one.name);
			programName[one.name] = name;
			if (one.hints.some(({ word: hint }) => hint === 'hint_screen_texture')) behind.push(name);
			else {
				const knob = one.array ? null : knobOf(one, own, known);
				if (knob) knobs.push(knob);
				else if (sizeOf(one.type)) given.push({ name, type: one.type, length: one.array ? one.length : undefined, value: (one.start && valueOf(one.start, known)) ?? (one.type.startsWith('mat') && !one.array ? unit(one.type) : Array(sizeOf(one.type) * (one.length ?? 1)).fill(0)) });
			}
			// In the line that names it: a mistake further on is told there.
			const lead = own.slice(0, own.search(/\S/)), rest = onlyLines(own.slice(lead.length));
			const line = `${onlyLines(lead)}uniform ${one.type} ${name}${one.array ? `[${one.length ?? 1}]` : ''};${rest}`;
			written.set(part, { vertex: line, fragment: line });
			continue;
		}
		if (first === 'varying') {
			const said = part.said.slice(1).filter(({ text: one }) => !PRECISION.has(one) && one !== 'smooth' && one !== ';');
			const flat = said[0]?.text === 'flat';
			if (flat) said.shift();
			const [type, name, ...rest] = said;
			if (!type || !name) return { trouble: { why: 'unreadable', line: part.said[0].line } };
			varyings.push({ type: type.text, name: named(name.text), flat: flat || /^[iu]/.test(type.text), array: rest.map(({ text: one }) => one).join('') });
			written.set(part, blank);
			continue;
		}
		const same = listsWritten(part.tokens, word);
		written.set(part, { vertex: same, fragment: same });
	}
	if (!functions.has('fragment') && !functions.has('vertex')) return { trouble: { why: 'no_start' } };

	/** The functions that one of the two programs needs, from where it starts. */
	const needed = (start: string): Set<Part> => {
		const found = new Set<Part>(), ways = [start];
		for (const name of ways) for (const part of functions.get(name) ?? []) {
			if (found.has(part)) continue;
			found.add(part);
			for (const token of part.tokens) if (token.kind === 'word' && functions.has(token.text) && !stages.has(token.text)) ways.push(token.text);
		}
		return found;
	};
	const inVertex = needed('vertex'), inFragment = needed('fragment');
	// A macro can call a function as well.
	const inOrders = new Set(tokens.flatMap((token) => (token.kind === 'order' ? token.text.match(/[A-Za-z_]\w*/g) ?? [] : [])));
	for (const [name, all] of functions) if (!stages.has(name) && inOrders.has(name)) for (const part of all) { inVertex.add(part); inFragment.add(part); }

	const body = (stage: 'vertex' | 'fragment') => parts.map((part) => {
		const done = written.get(part);
		if (done) return done[stage];
		return (stage === 'vertex' ? inVertex : inFragment).has(part) ? listsWritten(part.tokens, word) : onlyLines(part.tokens.map((token) => token.text).join(''));
	}).join('');
	const travel = (way: 'in' | 'out') => varyings.map((one) => `${one.flat ? 'flat ' : ''}${way} ${one.type} wabi_to_${one.name}${one.array};\n${one.type} ${one.name}${one.array};\n`).join('');
	const ways = whole.either ? EITHER_WAY : '', vertexHead = VERTEX + ways + travel('out'), fragmentHead = FRAGMENT + ways + travel('in');
	const roomy = functions.has('vertex') && functions.get('vertex')!.some((part) => part.tokens.some((token) => token.text === 'VERTEX'));
	const uses = (name: string) => tokens.some((token) => token.kind !== 'note' && (token.text === name || (token.kind === 'order' && new RegExp(`\\b${name}\\b`).test(token.text))));
	const sprite = uses('TEXTURE') || uses('TEXTURE_PIXEL_SIZE') || readsColor(functions.get('fragment')?.[0]);
	const plan: ShaderPlan = {
		language: 'godot',
		vertex: `${vertexHead}${body('vertex')}
void main() {
	wabi_UV = wabi_corner;
	wabi_COLOR = vec4(1.0);
	wabi_VERTEX = (wabi_corner - 0.5) * wabi_field;
	wabi_VERTEX_ID = gl_VertexID;
	${functions.has('vertex') ? 'wabi_vertex();' : ''}
	wabi_to_UV = wabi_UV;
	wabi_to_COLOR = wabi_COLOR;
	wabi_to_VERTEX = wabi_VERTEX;
	${varyings.map((one) => `wabi_to_${one.name} = ${one.name};`).join(' ')}
	vec2 place = (wabi_MODEL_MATRIX * vec4(wabi_VERTEX, 0.0, 1.0)).xy / (wabi_field * 0.5) * wabi_room;
	gl_PointSize = wabi_POINT_SIZE;
	gl_Position = vec4(place.x, -place.y, 0.0, 1.0);
}
`,
		fragment: `${fragmentHead}${body('fragment')}
void main() {
	wabi_UV = wabi_to_UV;
	wabi_VERTEX = wabi_to_VERTEX;
	wabi_POINT_COORD = wabi_UV;
	wabi_SCREEN_PIXEL_SIZE = 1.0 / wabi_size;
	wabi_FRAGCOORD = vec4(gl_FragCoord.x, wabi_size.y - gl_FragCoord.y, gl_FragCoord.zw);
	wabi_SCREEN_UV = wabi_FRAGCOORD.xy * wabi_SCREEN_PIXEL_SIZE;
	wabi_COLOR = wabi_to_COLOR * texture(wabi_TEXTURE, wabi_UV);
	${varyings.map((one) => `${one.name} = wabi_to_${one.name};`).join(' ')}
	${functions.has('fragment') ? 'wabi_fragment();' : ''}
	wabi_out = wabi_COLOR;
}
`,
		before: { vertex: lineCount(vertexHead), fragment: lineCount(fragmentHead) },
		knobs, given, programName, sprite,
		behind: uses('SCREEN_TEXTURE') ? [...behind, 'wabi_SCREEN_TEXTURE'] : behind,
		wide: !sprite && (uses('SCREEN_UV') || uses('FRAGCOORD') || behind.length > 0) && !uses('UV'),
		roomy, topDown: true,
		leftOut: functions.has('light') ? ['light'] : []
	};
	return { plan };
}

/** One on the diagonal. */
const unit = (type: string): number[] => {
	const size = sizeOf(type), side = Math.sqrt(size);
	return Array.from({ length: size }, (_, n) => (n % (side + 1) === 0 ? 1 : 0));
};
