/**
 * Shaders in the browser's own language, in the ways people write them: `mainImage` with `iTime`, a plain
 * `main` with `gl_FragColor` or an `out` of its own, and the Interactive Shader Format, whose header names
 * what can be turned. All of them become one kind of program (GLSL ES 3.00), line for line.
 */
import { counts, onlyLines, partsOf, sizeOf, tokensOf, Unbalanced, valueOf, type Part, type Token } from './tokens';
import { lineCount, roundStep, safeName, type Feed, type Given, type Knob, type Reading, type ShaderPlan } from './plan';
import { openRange } from './readGodot';

/** Names that many shaders share. The player gives them what they mean. */
const FEEDS: Record<string, Feed> = {
	iTime: 'time', iGlobalTime: 'time', u_time: 'time', uTime: 'time', u_Time: 'time', time: 'time', TIME: 'time',
	iResolution: 'size', u_resolution: 'size', uResolution: 'size', resolution: 'size', RENDERSIZE: 'size', u_viewport: 'size',
	iMouse: 'press', u_mouse: 'pointer', uMouse: 'pointer', u_pointer: 'pointer', mouse: 'pointer01',
	iTimeDelta: 'delta', TIMEDELTA: 'delta', u_delta: 'delta', iFrame: 'frame', FRAMEINDEX: 'frame', u_frame: 'frame', iFrameRate: 'rate',
	iDate: 'date', DATE: 'date', u_date: 'date', u_active: 'active', u_accent: 'accent', iChannelResolution: 'picture-sizes'
};
/** Those that a file may use without naming them first, as the place it was written in names them. */
const UNNAMED: Record<string, string> = {
	iTime: 'float', iGlobalTime: 'float', iResolution: 'vec3', iMouse: 'vec4', iTimeDelta: 'float', iFrame: 'int', iFrameRate: 'float', iDate: 'vec4', iSampleRate: 'float',
	u_time: 'float', u_resolution: 'vec2', u_mouse: 'vec2', u_viewport: 'vec2', u_pointer: 'vec2', u_velocity: 'vec2', u_active: 'float', u_accent: 'vec3', u_trail_count: 'int',
	iChannel0: 'sampler2D', iChannel1: 'sampler2D', iChannel2: 'sampler2D', iChannel3: 'sampler2D'
};
const HEADER_WORDS: Record<string, string> = { TIME: 'float', TIMEDELTA: 'float', RENDERSIZE: 'vec2', DATE: 'vec4', FRAMEINDEX: 'int' };
/** The language's own functions since 3.00. A file from before may have made one of these itself. */
const NEWER = new Set('round roundEven trunc sinh cosh tanh asinh acosh atanh isnan isinf transpose inverse determinant outerProduct modf texture textureLod textureGrad texelFetch textureSize dFdx dFdy fwidth packHalf2x16 unpackHalf2x16 floatBitsToInt intBitsToFloat'.split(' '));
const OLD_CALLS: Record<string, string> = { texture2D: 'texture', textureCube: 'texture', texture2DLod: 'textureLod', texture2DLodEXT: 'textureLod', texture2DProj: 'textureProj', texture2DGradEXT: 'textureGrad', texture2DRect: 'texture' };
const PRECISION = new Set(['lowp', 'mediump', 'highp']);

const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler3D;
precision highp samplerCube;
precision highp sampler2DArray;
precision highp isampler2D;
precision highp isampler3D;
precision highp isamplerCube;
precision highp isampler2DArray;
precision highp usampler2D;
precision highp usampler3D;
precision highp usamplerCube;
precision highp usampler2DArray;
`;

interface HeaderInput { NAME?: unknown; TYPE?: unknown; LABEL?: unknown; MIN?: unknown; MAX?: unknown; DEFAULT?: unknown; VALUES?: unknown; LABELS?: unknown }
interface Header { INPUTS?: unknown; PASSES?: unknown; IMPORTED?: unknown }

/** The JSON in the first note of an Interactive Shader Format file. */
function headerOf(text: string): Header | null {
	const note = /^\s*\/\*\s*(\{[\s\S]*?\})\s*\*\//.exec(text);
	if (!note) return null;
	try {
		const read: unknown = JSON.parse(note[1]);
		return read && typeof read === 'object' && ('INPUTS' in read || 'ISFVSN' in read || 'PASSES' in read) ? read as Header : null;
	} catch {
		return null;
	}
}

const numbers = (value: unknown, size: number, otherwise: number): number[] => {
	const list = Array.isArray(value) ? value : [value];
	return Array.from({ length: size }, (_, n) => {
		const one = list[list.length === 1 ? 0 : n];
		return typeof one === 'number' && Number.isFinite(one) ? one : typeof one === 'boolean' ? Number(one) : otherwise;
	});
};

/** What one entry of the header's INPUTS lets people turn, and the type that it has in the program. */
function inputOf(one: HeaderInput): { type: string; knob: Knob } | null {
	if (!one || typeof one.NAME !== 'string' || !/^[A-Za-z_]\w*$/.test(one.NAME)) return null;
	const name = one.NAME, label = typeof one.LABEL === 'string' ? one.LABEL : undefined;
	switch (one.TYPE) {
		case 'float': {
			const min = numbers(one.MIN, 1, 0)[0], max = numbers(one.MAX, 1, Math.max(1, min + 1))[0], start = numbers(one.DEFAULT, 1, min);
			return { type: 'float', knob: { kind: 'number', name, label, type: 'float', parts: 1, whole: false, min, max: max > min ? max : min + 1, step: roundStep(max - min), start } };
		}
		case 'point2D': {
			// Without a range it is a place in pixels.
			const min = Math.min(...numbers(one.MIN, 2, 0)), max = Math.max(...numbers(one.MAX, 2, one.MIN === undefined ? 1000 : min + 1));
			return { type: 'vec2', knob: { kind: 'number', name, label, type: 'vec2', parts: 2, whole: false, min, max, step: roundStep(max - min), start: numbers(one.DEFAULT, 2, min) } };
		}
		case 'bool': case 'event': return { type: 'bool', knob: { kind: 'switch', name, label, type: 'bool', start: numbers(one.DEFAULT, 1, 0) } };
		case 'long': {
			const values = Array.isArray(one.VALUES) ? one.VALUES.filter((value): value is number => typeof value === 'number') : [], labels = Array.isArray(one.LABELS) ? one.LABELS : [];
			if (values.length) return { type: 'int', knob: { kind: 'choice', name, label, type: 'int', options: values.map((value, n) => ({ value, label: String(labels[n] ?? value) })), start: numbers(one.DEFAULT, 1, values[0]) } };
			const min = numbers(one.MIN, 1, 0)[0], max = numbers(one.MAX, 1, min + 10)[0];
			return { type: 'int', knob: { kind: 'number', name, label, type: 'int', parts: 1, whole: true, min, max, step: 1, start: numbers(one.DEFAULT, 1, min) } };
		}
		case 'color': return { type: 'vec4', knob: { kind: 'color', name, label, type: 'vec4', parts: 4, start: numbers(one.DEFAULT, 4, 1) } };
		case 'image': case 'audio': case 'audioFFT': return { type: 'sampler2D', knob: { kind: 'picture', name, label, own: one.TYPE === 'image' ? 'sprite' : 'noise', open: true, colors: false, clamp: false, sharp: false } };
		default: return null;
	}
}

/** A plain `uniform float glow;`: nobody says how far it goes, so it goes from 0 to 1, or around where it starts. */
function plainKnob(type: string, name: string, start: number[] | null): Knob | null {
	const size = sizeOf(type);
	if (type === 'sampler2D') return { kind: 'picture', name, own: 'noise', open: true, colors: false, clamp: false, sharp: false };
	if (!size || size > 4 || type.startsWith('bvec')) return null;
	const all = (value: number[]) => Array.from({ length: size }, (_, n) => value[value.length === 1 ? 0 : n] ?? 0);
	if (type === 'bool') return { kind: 'switch', name, type, start: all(start ?? [0]) };
	if (type.startsWith('vec') && size >= 3 && /colou?r|tint|albedo/i.test(name)) return { kind: 'color', name, type, parts: size as 3 | 4, start: all(start ?? [0.5]).map((n, at) => (at === 3 && !start ? 1 : n)) };
	const whole = !/^(float|vec\d)$/.test(type), from = all(start ?? [whole ? 1 : 0.5]);
	const range = !whole && from.every((n) => n >= 0 && n <= 1) ? { min: 0, max: 1, step: 0.01 } : openRange(from, whole);
	return { kind: 'number', name, type, parts: size as 1 | 2 | 3 | 4, whole, ...range, start: from };
}

/** What a shader gets from the corners in front of it, guessed from its type and name. */
function fromCorner(type: string, name: string): string {
	if (type === 'vec2') return 'wabi_corner';
	if (type === 'vec3') return /nor/i.test(name) ? 'vec3(0.0, 0.0, 1.0)' : /colou?r/i.test(name) ? 'vec3(1.0)' : 'vec3(wabi_corner * 2.0 - 1.0, 0.0)';
	if (type === 'vec4') return /pos/i.test(name) ? 'vec4(wabi_corner * 2.0 - 1.0, 0.0, 1.0)' : 'vec4(1.0)';
	return sizeOf(type) ? `${type}(0)` : '';
}

export function readGlsl(text: string): Reading {
	const tokens = tokensOf(text);
	let parts: Part[];
	try { parts = partsOf(tokens); } catch (wrong) {
		return { trouble: wrong instanceof Unbalanced ? { why: 'bracket', line: wrong.line, word: wrong.sign } : { why: 'unreadable' } };
	}
	const order = (words: RegExp) => tokens.find((token) => token.kind === 'order' && words.test(token.text));
	const include = order(/^#\s*(include|import|pragma\s+glslify)\b/);
	if (include) return { trouble: { why: 'other_file', line: include.line } };
	const makes = new Set(parts.filter((part) => part.kind === 'function').map((part) => part.name!));
	const says = (name: string) => tokens.some((token) => (token.kind === 'word' && token.text === name) || (token.kind === 'order' && new RegExp(`\\b${name}\\b`).test(token.text)));
	if (!makes.has('main') && !makes.has('mainImage')) return { trouble: { why: 'no_start' } };
	if (!makes.has('mainImage') && says('gl_Position')) return { trouble: { why: 'corners_only' } };
	const header = headerOf(text);
	if (header && Array.isArray(header.PASSES) && (header.PASSES.length > 1 || header.PASSES.some((pass) => pass && typeof pass === 'object' && 'TARGET' in pass))) return { trouble: { why: 'passes' } };

	if (header?.IMPORTED && typeof header.IMPORTED === 'object' && Object.keys(header.IMPORTED).length) return { trouble: { why: 'other_file' } };

	const version = /^#\s*version\s+(\d+)/.exec(order(/^#\s*version\b/)?.text ?? '')?.[1];
	const old = version ? Number(version) < 130 : !tokens.some((token) => token.kind === 'word' && token.text === 'texture') || says('texture2D') || says('gl_FragColor');
	const word = (token: Token, next?: string, last?: string): string => {
		const one = token.text;
		if (last === '.') return one;
		if (one === 'main' || one === 'gl_FragCoord' || one === 'gl_FrontFacing' || one === 'gl_PointCoord') return one;
		if (one === 'gl_FragColor' || one === 'gl_FragData') return 'wabi_color';
		if (makes.has(one) && NEWER.has(one)) return `own_${one}`;
		if (one in OLD_CALLS && next === '(') return OLD_CALLS[one];
		// A picture that is called "texture".
		if (old && one === 'texture' && next !== '(') return 'own_texture';
		return safeName(one);
	};

	const knobs: Knob[] = [], given: Given[] = [], programName: Record<string, string> = Object.create(null), corners: { type: string; name: string }[] = [], blanks: ShaderPlan['blanks'] = [], outs: string[] = [];
	const named = new Set<string>();
	let needsColor = says('gl_FragColor') || says('gl_FragData');
	const take = (name: string, type: string, start: number[] | null, length?: number) => {
		named.add(name);
		const safe = word({ kind: 'word', text: name, line: 0 });
		const feed = FEEDS[name];
		if (feed) given.push({ name: safe, type, feed, length });
		else if (/^[iu]?sampler/.test(type) && (type !== 'sampler2D' || length !== undefined)) blanks.push({ name: safe, type, length });
		else if (length !== undefined) { if (sizeOf(type)) given.push({ name: safe, type, length, value: Array(sizeOf(type) * length).fill(0) }); }
		else {
			const knob = name in UNNAMED && type !== 'sampler2D' ? null : plainKnob(type, name, start);
			if (knob) { knobs.push(knob); programName[name] = safe; }
			else if (sizeOf(type)) given.push({ name: safe, type, value: start ?? Array(sizeOf(type)).fill(name === 'iSampleRate' ? 44100 : 0) });
		}
	};

	const body = parts.map((part): string => {
		const own = part.tokens.map((token) => token.text).join('');
		const plain = () => part.tokens.map((token, at) => {
			if (token.kind === 'order') {
				if (/^#\s*(version|extension)\b/.test(token.text)) return onlyLines(token.text);
				return token.text.replace(/\b[A-Za-z_]\w*\b/g, (one, place: number, whole: string) =>
					(/^#\s*$/.test(whole.slice(0, place)) || one === 'defined' || one === 'GL_ES' ? one : word({ kind: 'word', text: one, line: 0 }, whole[place + one.length], whole[place - 1])));
			}
			if (token.kind !== 'word') return token.text;
			let next = at + 1, last = at - 1;
			while (part.tokens[next] && !counts(part.tokens[next])) next += 1;
			while (part.tokens[last] && !counts(part.tokens[last])) last -= 1;
			return word(token, part.tokens[next]?.text, part.tokens[last]?.text);
		}).join('');
		if (part.kind === 'function') {
			// Said before it is made.
			return plain();
		}
		let said = part.said.map((token) => token.text);
		if (said[0] === 'precision') return onlyLines(own);
		if (said[0] === 'layout') said = said.slice(said.indexOf(')') + 1);
		const lead = own.slice(0, Math.max(0, own.search(/\S/)));
		const line = (written: string) => `${onlyLines(lead)}${written}${onlyLines(own.slice(lead.length))}`;
		if (said[0] === 'uniform') {
			const rest = part.said.slice(part.said.findIndex((token) => token.text === 'uniform') + 1).filter((token) => !PRECISION.has(token.text));
			const type = rest[0]?.text;
			// A block of values, which nothing here fills.
			if (!type || rest[1]?.text === '{') return plain();
			const names: string[] = [];
			let one: Token[] = [], deep = 0;
			const settle = () => {
				if (!one.length) return;
				const equals = one.findIndex((token) => token.text === '='), before = equals < 0 ? one : one.slice(0, equals);
				const bracket = before.findIndex((token) => token.text === '['), name = before[0].text;
				const length = bracket < 0 ? undefined : valueOf(before.slice(bracket + 1, before.findIndex((token) => token.text === ']'))) ?.[0] ?? 1;
				take(name, type, equals < 0 ? null : valueOf(one.slice(equals + 1)), length);
				names.push(word(before[0]) + (length === undefined ? '' : `[${before.slice(bracket + 1, before.findIndex((token) => token.text === ']')).map((token) => token.text).join('')}]`));
				one = [];
			};
			for (const token of rest.slice(1)) {
				if (token.text === ';' || (token.text === ',' && !deep)) { settle(); continue; }
				if (token.text === '(') deep += 1;
				if (token.text === ')') deep -= 1;
				one.push(token);
			}
			return line(names.length ? `uniform ${type} ${names.join(', ')};` : '');
		}
		const way = said.find((one) => !['flat', 'smooth', 'centroid', 'invariant', ...PRECISION].includes(one));
		if (way === 'varying' || way === 'in' || way === 'attribute') {
			const rest = part.said.slice(part.said.findIndex((token) => token.text === way) + 1).filter((token) => !PRECISION.has(token.text) && token.text !== ';' && token.text !== ',');
			const type = rest[0]?.text, names = rest.slice(1).filter((token) => token.kind === 'word').map((token) => word(token));
			if (!type || !names.length || names[0].startsWith('gl_')) return onlyLines(own);
			const flat = /^[iub]/.test(type) ? 'flat ' : '';
			for (const name of names) corners.push({ type: flat + type, name });
			return line(`${flat}in ${type} ${names.join(', ')};`);
		}
		if (way === 'out') outs.push(said.at(-2) ?? '');
		return plain();
	}).join('');

	let extra = '';
	if (header) {
		for (const one of Array.isArray(header.INPUTS) ? header.INPUTS as HeaderInput[] : []) {
			const input = inputOf(one);
			if (!input || named.has(input.knob.name)) continue;
			const safe = word({ kind: 'word', text: input.knob.name, line: 0 });
			named.add(input.knob.name);
			knobs.push(input.knob);
			programName[input.knob.name] = safe;
			extra += `uniform ${input.type} ${safe};\n`;
		}
		for (const [name, type] of Object.entries(HEADER_WORDS)) if (!named.has(name)) { extra += `uniform ${type} ${name};\n`; take(name, type, null); }
		extra += 'in vec2 isf_FragNormCoord;\nconst int PASSINDEX = 0;\n#define IMG_SIZE(one) vec2(textureSize(one, 0))\n#define IMG_PIXEL(one, place) texture(one, (place) / vec2(textureSize(one, 0)))\n#define IMG_NORM_PIXEL(one, place) texture(one, place)\n#define IMG_THIS_PIXEL(one) texture(one, isf_FragNormCoord)\n#define IMG_THIS_NORM_PIXEL(one) texture(one, isf_FragNormCoord)\n#define IMG_NORM_THIS_PIXEL(one) texture(one, isf_FragNormCoord)\n#define vv_FragNormCoord isf_FragNormCoord\n';
		corners.push({ type: 'vec2', name: 'isf_FragNormCoord' });
	}
	for (const [name, type] of Object.entries(UNNAMED)) if (!named.has(name) && !makes.has(name) && says(name)) { extra += `uniform ${type} ${name};\n`; take(name, type, null); }
	if (!named.has('iChannelResolution') && says('iChannelResolution')) { extra += 'uniform vec3 iChannelResolution[4];\n'; take('iChannelResolution', 'vec3', null, 4); }
	if (!named.has('u_trail') && says('u_trail')) { extra += 'uniform vec4 u_trail[12];\n'; take('u_trail', 'vec4', null, 12); }

	const image = makes.has('mainImage') && !makes.has('main');
	if (image) needsColor = true;
	// An old file may write its colour as the first of a list.
	const list = says('gl_FragData');
	const head = `${HEAD}${needsColor ? `layout(location = 0) out vec4 wabi_color${list ? '[1]' : ''};\n` : ''}${extra}`;
	return {
		plan: {
			language: 'glsl',
			vertex: `#version 300 es
precision highp float;
in vec2 wabi_corner;
${corners.map((one) => `${one.type.startsWith('flat ') ? 'flat out ' + one.type.slice(5) : 'out ' + one.type} ${one.name};`).join('\n')}
void main() {
	${corners.map((one) => [one.name, fromCorner(one.type.replace('flat ', ''), one.name)]).filter(([, value]) => value).map(([name, value]) => `${name} = ${value};`).join(' ')}
	gl_Position = vec4(wabi_corner * 2.0 - 1.0, 0.0, 1.0);
}
`,
			fragment: `${head}${body}${image ? '\nvoid main() {\n\tvec4 color = vec4(0.0, 0.0, 0.0, 1.0);\n\tmainImage(color, gl_FragCoord.xy);\n\twabi_color = vec4(color.rgb, 1.0);\n}\n' : '\n'}`,
			before: { vertex: 0, fragment: lineCount(head) },
			knobs, given, programName, sprite: false, behind: [], wide: true, roomy: false, topDown: false, solid: null, depth: [], blanks, leftOut: []
		}
	};
}
