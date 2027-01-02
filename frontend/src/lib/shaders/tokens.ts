/** The words and signs of a shader's text. Nothing is thrown away: put together again, they are the text. */
export interface Token {
	kind: 'blank' | 'note' | 'order' | 'word' | 'number' | 'sign';
	text: string;
	line: number;
}

const PIECES =
	/(\s+)|(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|(\.\d+(?:[eE][+-]?\d+)?[fFuU]?|0[xX][0-9a-fA-F]+[uU]?|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?[fFuU]?)|([A-Za-z_]\w*)|([\s\S])/gy;

export function tokensOf(text: string): Token[] {
	const out: Token[] = [];
	let line = 1, fresh = true;
	const add = (kind: Token['kind'], piece: string) => {
		out.push({ kind, text: piece, line });
		for (let at = piece.indexOf('\n'); at >= 0; at = piece.indexOf('\n', at + 1)) { line += 1; fresh = true; }
		if (kind !== 'blank' && kind !== 'note') fresh = false;
	};
	for (let at = 0; at < text.length; ) {
		// An order for the preprocessor goes to the end of its line, or further behind a \.
		if (fresh && text[at] === '#') {
			const order = /(?:\\\r?\n|\/\*[\s\S]*?\*\/|(?!\/[/*])[^\n])*/y;
			order.lastIndex = at;
			const piece = order.exec(text)![0];
			add('order', piece);
			at += piece.length;
			continue;
		}
		PIECES.lastIndex = at;
		const found = PIECES.exec(text)!;
		add(found[1] ? 'blank' : found[2] ? 'note' : found[3] ? 'number' : found[4] ? 'word' : 'sign', found[0]);
		at = PIECES.lastIndex;
	}
	return out;
}

export const counts = (token: Token): boolean => token.kind !== 'blank' && token.kind !== 'note' && token.kind !== 'order';

/** Nothing of a piece but its lines, so that what follows stays where it was. */
export const onlyLines = (text: string): string => text.replace(/[^\n]+/g, '');

/** One thing that a shader's text declares outside of every function. */
export interface Part {
	tokens: Token[];
	/** The tokens that say something. */
	said: Token[];
	kind: 'function' | 'other';
	/** A function's name. */
	name?: string;
}

/** A bracket without its other half, as a line. */
export class Unbalanced extends Error {
	constructor(readonly line: number, readonly sign: string) { super(`${sign} in line ${line}`); }
}

const PAIRS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

/** The parts of a text, in order, with everything that stands between them. */
export function partsOf(tokens: Token[]): Part[] {
	const parts: Part[] = [];
	const open: Token[] = [];
	let part: Token[] = [], body = false;
	const close = (kind: Part['kind']) => {
		const said = part.filter(counts);
		const round = said.findIndex((token) => token.text === '(');
		parts.push({ tokens: part, said, kind, name: kind === 'function' ? said[round - 1]?.text : undefined });
		part = [];
		body = false;
	};
	for (const token of tokens) {
		part.push(token);
		if (token.kind !== 'sign') {
			// An order between two parts belongs to neither.
			if (token.kind === 'order' && !open.length && !part.some(counts)) close('other');
			continue;
		}
		if (PAIRS[token.text]) {
			if (token.text === '{' && !open.length) body = part.filter(counts).at(-2)?.text === ')';
			open.push(token);
		} else if (token.text === ')' || token.text === ']' || token.text === '}') {
			const begun = open.pop();
			if (!begun || PAIRS[begun.text] !== token.text) throw new Unbalanced(token.line, token.text);
			if (!open.length && token.text === '}' && body) close('function');
		} else if (token.text === ';' && !open.length) close('other');
	}
	if (open.length) throw new Unbalanced(open[0].line, open[0].text);
	if (part.length) close('other');
	return parts;
}

const CONSTANTS: Record<string, number> = { PI: Math.PI, TAU: Math.PI * 2, E: Math.E, true: 1, false: 0 };
const SIZES: Record<string, number> = {
	float: 1, int: 1, uint: 1, bool: 1, vec2: 2, vec3: 3, vec4: 4, ivec2: 2, ivec3: 3, ivec4: 4, uvec2: 2, uvec3: 3, uvec4: 4,
	bvec2: 2, bvec3: 3, bvec4: 4, mat2: 4, mat3: 9, mat4: 16
};
/** How many numbers a type holds, 0 for one that is no number. */
export const sizeOf = (type: string): number => (Object.hasOwn(SIZES, type) ? SIZES[type] : 0);

/** The numbers that a written value stands for, such as `vec3(0.2, 1.0 / 3.0, PI)`, or null where it takes more than arithmetic.
 * `known` are the names that the file itself gave a number. */
export function valueOf(tokens: Token[], known?: ReadonlyMap<string, number[]>): number[] | null {
	const said = tokens.filter(counts);
	let at = 0;
	const both = (a: number[], b: number[], how: (x: number, y: number) => number) =>
		Array.from({ length: Math.max(a.length, b.length) }, (_, n) => how(a[a.length === 1 ? 0 : n] ?? 0, b[b.length === 1 ? 0 : n] ?? 0));
	const list = (end: string): number[] => {
		const all: number[] = [];
		if (said[at]?.text === end) { at += 1; return all; }
		for (;;) {
			all.push(...sum());
			const sign = said[at++]?.text;
			if (sign === end) return all;
			if (sign !== ',') throw new Error('list');
		}
	};
	const one = (): number[] => {
		const token = said[at++];
		if (!token) throw new Error('end');
		if (token.text === '-') return one().map((n) => -n);
		if (token.text === '+') return one();
		if (token.text === '(') { const inside = sum(); if (said[at++]?.text !== ')') throw new Error('bracket'); return inside; }
		if (token.text === '{') return list('}');
		if (token.kind === 'number') return [/^0x/i.test(token.text) ? parseInt(token.text, 16) : parseFloat(token.text)];
		if (token.kind !== 'word') throw new Error('sign');
		const size = sizeOf(token.text);
		if (size) {
			let array = false;
			while (said[at]?.text === '[') { array = true; while (said[at] && said[at].text !== ']') at += 1; at += 1; }
			if (said[at++]?.text !== '(') throw new Error('type');
			const given = list(')');
			if (array) return given;
			if (given.length !== 1 || size === 1) return given.slice(0, size);
			// One number in a matrix stands on its diagonal.
			if (!token.text.startsWith('mat')) return Array(size).fill(given[0]);
			const side = Math.sqrt(size);
			return Array.from({ length: size }, (_, n) => (n % (side + 1) === 0 ? given[0] : 0));
		}
		const named = known?.get(token.text);
		if (named) return named;
		if (Object.hasOwn(CONSTANTS, token.text)) return [CONSTANTS[token.text]];
		throw new Error('word');
	};
	const product = (): number[] => {
		let value = one();
		while (said[at]?.text === '*' || said[at]?.text === '/') {
			const times = said[at++].text === '*';
			value = both(value, one(), times ? (x, y) => x * y : (x, y) => x / y);
		}
		return value;
	};
	function sum(): number[] {
		let value = product();
		while (said[at]?.text === '+' || said[at]?.text === '-') {
			const plus = said[at++].text === '+';
			value = both(value, product(), plus ? (x, y) => x + y : (x, y) => x - y);
		}
		return value;
	}
	try {
		const value = sum();
		return at === said.length && value.length && value.every(Number.isFinite) ? value : null;
	} catch {
		return null;
	}
}
