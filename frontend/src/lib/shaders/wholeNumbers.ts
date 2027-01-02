/**
 * Godot takes a whole number where a function wants one with a point: `mix(0, 1, UV.x)`, `clamp(a, 0, 1)`.
 * A browser does not. Only numbers that stand in a call are meant here: `float a = 1;` is a mistake in Godot as well.
 */
import { counts, tokensOf, type Part, type Token } from './tokens';

/** Here a whole number may be meant as one, as in `max(rows, 2)`: what stands beside it decides, and only the browser knows that. */
const EITHER = ['min', 'max', 'clamp'];
const isEither = (word: string): boolean => EITHER.includes(word);
/** These take numbers with a point and nothing else. The file's own structs and macros are not meant: they may want a whole one. */
const POINTED = new Set(
	('radians degrees sin cos tan asin acos atan sinh cosh tanh asinh acosh atanh pow exp log exp2 log2 sqrt inversesqrt floor trunc round roundEven ceil fract mod mix step smoothstep ' +
	'length distance dot cross normalize reflect refract faceforward fma isnan isinf dFdx dFdy dFdxCoarse dFdxFine dFdyCoarse dFdyFine fwidth fwidthCoarse fwidthFine texture textureLod textureProj textureProjLod textureGrad').split(' ')
);
const BEFORE_A_BRACKET = new Set(['if', 'while', 'for', 'switch', 'return', 'layout', 'defined', 'case', 'else', 'do']);
const QUALIFIERS = new Set(['in', 'out', 'inout', 'const', 'lowp', 'mediump', 'highp']);

/** Which places of the file's own functions take a `float`. Where another one of that name takes a whole number, that one is meant. */
export function floatPlaces(functions: Iterable<[string, Part[]]>): Map<string, boolean[]> {
	const out = new Map<string, boolean[]>();
	for (const [name, all] of functions) {
		const ways = all.map(({ said }) => {
			const places: boolean[] = [];
			let fresh = true;
			for (let at = said.findIndex(({ text }) => text === '(') + 1; at > 0 && at < said.length && said[at].text !== ')'; at++) {
				if (said[at].text === ',') { fresh = true; continue; }
				if (!fresh || QUALIFIERS.has(said[at].text)) continue;
				places.push(said[at].text === 'float' && said[at + 1]?.text !== '[');
				fresh = false;
			}
			return places;
		});
		out.set(name, (ways[0] ?? []).map((_one, place) => ways.every((way) => way[place] !== false)));
	}
	return out;
}

const WHOLE = /^(0x[\da-f]+|\d+)u?$/i;
/** `#define ROWS 4`: names that are whole numbers once the browser has put them in. A `const int` is none in Godot either. */
export function wholeNames(tokens: Token[]): Set<string> {
	const out = new Set<string>();
	for (const token of tokens) {
		const given = token.kind === 'order' ? /^#\s*define\s+([A-Za-z_]\w*)[ \t]+(\S.*)$/.exec(token.text) : null, said = given ? tokensOf(given[2]).filter(counts) : [];
		if (said.some(({ text }) => WHOLE.test(text) || out.has(text)) && said.every(({ text }) => WHOLE.test(text) || out.has(text) || /^[-+*/%()]$/.test(text))) out.add(given![1]);
	}
	return out;
}

interface Found {
	/** What is whole from its first word to its last, where a number with a point is wanted. Worked out first and turned into one then, so `5 / 2` stays 2. */
	from: Set<Token>;
	to: Set<Token>;
	/** Calls of `min`, `max` and `clamp`, and whether a whole number stands in one. */
	calls: Set<Token>;
	either: boolean;
}
export function wholeNumbers(tokens: Token[], own: ReadonlyMap<string, boolean[]>, names: ReadonlySet<string>): Found {
	const found: Found = { from: new Set(), to: new Set(), calls: new Set(), either: false };
	type Call = { name: string | null; place: number; plain: boolean; whole: boolean; first?: Token };
	const open: Call[] = [];
	let before: Token | undefined;
	/** One argument is over, and `before` is its last word. */
	const settle = (call: Call) => {
		if (!call.plain || !call.whole || !call.name) return;
		if (isEither(call.name) && !own.has(call.name)) found.either = true;
		else if (own.has(call.name) ? own.get(call.name)![call.place] : POINTED.has(call.name)) { found.from.add(call.first!); found.to.add(before!); }
	};
	for (const token of tokens) {
		if (!counts(token)) continue;
		const now = open.at(-1);
		if (token.text === ',' || token.text === ';') { if (now) { settle(now); Object.assign(now, { place: now.place + 1, plain: true, whole: false, first: undefined }); } }
		else if (token.text === '(' || token.text === '[' || token.text === '{') {
			const name = token.text === '(' ? (before?.kind === 'word' && !BEFORE_A_BRACKET.has(before.text) ? before.text : null) : '';
			if (now) { now.first ??= token; if (name !== null) now.plain = false; }
			if (name && isEither(name) && !own.has(name)) found.calls.add(before!);
			open.push({ name, place: 0, plain: true, whole: false });
		} else if (token.text === ')' || token.text === ']' || token.text === '}') {
			const done = open.pop(), outer = open.at(-1);
			if (done?.name) settle(done);
			// A bracket for its own sake, as in `(1 + 2)`, belongs to what stands around it.
			else if (done && done.name === null && outer) { outer.plain &&= done.plain && done.place === 0; outer.whole ||= done.whole; }
		} else if (now) {
			now.first ??= token;
			if (WHOLE.test(token.text) || names.has(token.text)) now.whole = true;
			else if (!/^[-+*/%]$/.test(token.text)) now.plain = false;
		}
		before = token;
	}
	return found;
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
