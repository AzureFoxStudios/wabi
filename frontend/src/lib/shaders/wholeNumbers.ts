/**
 * Godot takes a whole number where a function wants one with a point: `mix(0, 1, UV.x)`, `clamp(a, 0, 1)`.
 * A browser does not. Only numbers that stand in a call are meant here: `float a = 1;` is a mistake in Godot as well.
 */
import { counts, type Part, type Token } from './tokens';

/** Here a whole number may be meant as one, as in `max(rows, 2)`: what stands beside it decides, and only the browser knows that. */
const EITHER = ['min', 'max', 'clamp'];
/** These take numbers with a point and nothing else. The file's own structs and macros are not meant: they may want a whole one. */
const POINTED = new Set(
	('radians degrees sin cos tan asin acos atan sinh cosh tanh asinh acosh atanh pow exp log exp2 log2 sqrt inversesqrt floor trunc round roundEven ceil fract mod mix step smoothstep ' +
	'length distance dot cross normalize reflect refract faceforward fma isnan isinf texture textureLod textureProj textureProjLod textureGrad').split(' ')
);
const BEFORE_A_BRACKET = new Set(['if', 'while', 'for', 'switch', 'return', 'layout', 'defined', 'case', 'else', 'do']);
const QUALIFIERS = new Set(['in', 'out', 'inout', 'const', 'lowp', 'mediump', 'highp']);

/** Which places of the file's own functions take a `float`. */
export function floatPlaces(functions: Iterable<[string, Part[]]>): Map<string, boolean[]> {
	const out = new Map<string, boolean[]>();
	for (const [name, all] of functions) {
		const places: boolean[] = [];
		for (const { said } of all) {
			let place = 0, fresh = true;
			for (let at = said.findIndex(({ text }) => text === '(') + 1; at > 0 && at < said.length && said[at].text !== ')'; at++) {
				if (said[at].text === ',') { place += 1; fresh = true; continue; }
				if (!fresh || QUALIFIERS.has(said[at].text)) continue;
				places[place] ||= said[at].text === 'float' && said[at + 1]?.text !== '[';
				fresh = false;
			}
		}
		out.set(name, places);
	}
	return out;
}

/** The whole numbers that need a point, and whether one of them stands in a `min`, `max` or `clamp`. */
export function wholeNumbers(tokens: Token[], own: ReadonlyMap<string, boolean[]>): { pointed: Set<Token>; either: boolean } {
	const pointed = new Set<Token>();
	let either = false;
	type Call = { name: string | null; place: number; plain: boolean; numbers: Token[] };
	const open: Call[] = [];
	let before: Token | undefined;
	const settle = (call: Call) => {
		if (!call.plain || !call.numbers.length || !call.name) return;
		if (EITHER.includes(call.name) && !own.has(call.name)) either = true;
		else if (own.has(call.name) ? own.get(call.name)![call.place] : POINTED.has(call.name)) for (const one of call.numbers) pointed.add(one);
	};
	for (const token of tokens) {
		if (!counts(token)) continue;
		const now = open.at(-1);
		if (token.text === '(' || token.text === '[' || token.text === '{') {
			const name = token.text === '(' ? (before?.kind === 'word' && !BEFORE_A_BRACKET.has(before.text) ? before.text : null) : '';
			if (now && name !== null) now.plain = false;
			open.push({ name, place: 0, plain: true, numbers: [] });
		} else if (token.text === ')' || token.text === ']' || token.text === '}') {
			const done = open.pop(), outer = open.at(-1);
			if (done?.name) settle(done);
			// A bracket for its own sake, as in `(1 + 2)`, belongs to what stands around it.
			else if (done && done.name === null && outer) { outer.plain &&= done.plain; for (const one of done.numbers) outer.numbers.push(one); }
		} else if (!now) { /* outside of every bracket */ }
		else if (token.text === ',' || token.text === ';') { settle(now); now.place += 1; now.plain = true; now.numbers = []; }
		else if (token.kind === 'number' && /^\d+$/.test(token.text)) now.numbers.push(token);
		else if (!/^[-+*/]$/.test(token.text)) now.plain = false;
		before = token;
	}
	return { pointed, either };
}

/** `min`, `max` and `clamp` for both: the browser picks the one that fits. */
export const EITHER_WAY = (() => {
	const lines: string[] = [];
	for (const type of ['float', 'vec2', 'vec3', 'vec4']) {
		const others = type === 'float' ? ['float', 'int'] : [type, 'float', 'int'];
		for (const other of others) {
			const as = other === 'int' ? 'float(b)' : 'b', to = other === 'int' ? 'float(c)' : 'c';
			for (const name of ['min', 'max']) {
				lines.push(`${type} wabi_${name}(${type} a, ${other} b) { return ${name}(a, ${as}); }`);
				if (other !== type) lines.push(`${type} wabi_${name}(${other} a, ${type} b) { return ${name}(b, ${other === 'int' ? 'float(a)' : 'a'}); }`);
			}
			lines.push(`${type} wabi_clamp(${type} a, ${other} b, ${other} c) { return clamp(a, ${as}, ${to}); }`);
		}
		lines.push(`${type} wabi_clamp(${type} a, int b, float c) { return clamp(a, float(b), c); }`, `${type} wabi_clamp(${type} a, float b, int c) { return clamp(a, b, float(c)); }`);
	}
	for (const [one, all] of [['int', ['int', 'ivec2', 'ivec3', 'ivec4']], ['uint', ['uint', 'uvec2', 'uvec3', 'uvec4']]] as const) for (const type of all) for (const other of new Set([type, one])) {
		for (const name of ['min', 'max']) lines.push(`${type} wabi_${name}(${type} a, ${other} b) { return ${name}(a, b); }`);
		lines.push(`${type} wabi_clamp(${type} a, ${other} b, ${other} c) { return clamp(a, b, c); }`);
	}
	return `${lines.join('\n')}\n`;
})();
export const isEither = (word: string): boolean => EITHER.includes(word);
