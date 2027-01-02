/**
 * Godot's text files (`.tres`): a head for each piece, and lines of `name = value` under it.
 *
 * Nothing that it names is fetched. A file of somebody's may be made to trip a reader, so there is an end to
 * how deep a value goes, and names of every kind are fine.
 */

/** `Vector2(1, 2)`, `SubResource("id")`, `PackedInt32Array(…)`: what it is called and what it is made of. */
export interface Made { made: string; given: Value[] }
export type Value = number | boolean | string | null | Made | Value[] | Map<Value, Value>;
export interface Piece { type: string; id: string; has: Map<string, Value> }
export interface Tres {
	/** What the file as a whole is. */
	type: string;
	/** How old: 2 is from Godot 3. */
	format: number;
	root: Map<string, Value>;
	pieces: Map<string, Piece>;
	/** Files beside it, which are not here: their address in Godot. */
	files: Map<string, { type: string; path: string }>;
}

export class NoTres extends Error {
	constructor(readonly line: number) { super(`line ${line}`); }
}

const DEEPEST = 24;

class Reader {
	private at = 0;
	constructor(private text: string) {}

	get done() { this.blanks(); return this.at >= this.text.length; }
	wrong(): never { throw new NoTres(this.text.slice(0, this.at).split('\n').length); }
	blanks() {
		for (;;) {
			const sign = this.text[this.at];
			if (sign === ';') { const end = this.text.indexOf('\n', this.at); this.at = end < 0 ? this.text.length : end; }
			else if (sign !== undefined && /\s/.test(sign)) this.at += 1;
			else return;
		}
	}
	/** Whether this sign comes next. Then it is behind us. */
	sign(which: string): boolean {
		this.blanks();
		if (this.text[this.at] !== which) return false;
		this.at += 1;
		return true;
	}
	need(which: string) { if (!this.sign(which)) this.wrong(); }
	private match(pattern: RegExp): string | null {
		this.blanks();
		pattern.lastIndex = this.at;
		const found = pattern.exec(this.text)?.[0] ?? null;
		if (found !== null) this.at += found.length;
		return found;
	}
	word(): string { return this.match(/[A-Za-z_][\w]*/y) ?? this.wrong(); }
	/** The name before a `=`: `nodes/fragment/2/position`, or one with quotes. */
	name(): string { return this.text[this.at] === '"' ? this.string() : this.match(/[^\s="[\]]+/y) ?? this.wrong(); }
	string(): string {
		const from = this.match(/"(?:[^"\\]|\\[\s\S])*"/y) ?? this.wrong();
		return from.slice(1, -1).replace(/\\(u[0-9a-fA-F]{4}|[\s\S])/g, (_all, sign: string) => (sign.length > 1 ? String.fromCharCode(parseInt(sign.slice(1), 16)) : sign === 'n' ? '\n' : sign === 't' ? '\t' : sign === 'r' ? '\r' : sign));
	}
	value(deep = 0): Value {
		if (deep > DEEPEST) this.wrong();
		this.blanks();
		const sign = this.text[this.at];
		if (sign === '"') return this.string();
		if ((sign === '&' || sign === '^') && this.text[this.at + 1] === '"') { this.at += 1; return this.string(); }
		if (sign === '[') { this.at += 1; return this.list(']', deep); }
		if (sign === '{') {
			this.at += 1;
			const out = new Map<Value, Value>();
			while (!this.sign('}')) {
				const key = this.value(deep + 1);
				this.need(':');
				out.set(key, this.value(deep + 1));
				if (!this.sign(',')) { this.need('}'); break; }
			}
			return out;
		}
		const number = this.match(/[+-]?(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)/y);
		if (number) return Number(number);
		if (this.match(/-inf\b|inf_neg\b/y)) return -Infinity;
		const word = this.word();
		if (word === 'true' || word === 'false') return word === 'true';
		if (word === 'null' || word === 'nil') return null;
		if (word === 'inf') return Infinity;
		if (word === 'nan') return NaN;
		// `Array[Vector2]([…])`: what it holds is seen by itself.
		if (this.text[this.at] === '[') { this.at += 1; this.list(']', deep, true); }
		this.need('(');
		return { made: word, given: this.list(')', deep) };
	}
	private list(end: string, deep: number, words = false): Value[] {
		const out: Value[] = [];
		while (!this.sign(end)) {
			if (words) this.word(); else out.push(this.value(deep + 1));
			if (!this.sign(',')) { this.need(end); break; }
		}
		return out;
	}
	head(): { kind: string; has: Map<string, Value> } {
		this.need('[');
		const kind = this.word(), has = new Map<string, Value>();
		while (!this.sign(']')) { const name = this.word(); this.need('='); has.set(name, this.value()); }
		return { kind, has };
	}
	/** The lines until the next head. */
	lines(): Map<string, Value> {
		const has = new Map<string, Value>();
		while (!this.done && this.text[this.at] !== '[') { const name = this.name(); this.need('='); has.set(name, this.value()); }
		return has;
	}
}

export function readTres(text: string): Tres {
	const from = new Reader(text), out: Tres = { type: '', format: 3, root: new Map(), pieces: new Map(), files: new Map() };
	while (!from.done) {
		const { kind, has } = from.head(), lines = from.lines(), type = String(has.get('type') ?? ''), id = String(has.get('id') ?? '');
		if (kind === 'gd_resource') { out.type = type; out.format = Number(has.get('format') ?? 3); }
		else if (kind === 'ext_resource') out.files.set(id, { type, path: String(has.get('path') ?? '') });
		else if (kind === 'sub_resource') out.pieces.set(id, { type, id, has: lines });
		else if (kind === 'resource') out.root = lines;
	}
	return out;
}

export const isMade = (value: Value | undefined): value is Made => typeof value === 'object' && value !== null && 'made' in value;
/** The numbers of a `Vector2(1, 2)`, a list of numbers, a number or a switch. */
export function numbers(value: Value | undefined): number[] | null {
	if (typeof value === 'number') return [value];
	if (typeof value === 'boolean') return [value ? 1 : 0];
	const all = isMade(value) ? value.given : Array.isArray(value) ? value : null;
	return all && all.every((one) => typeof one === 'number') ? (all as number[]) : null;
}
/** The piece of the file that a value names, or the file beside it. */
export function pieceOf(tres: Tres, value: Value | undefined): Piece | null {
	return isMade(value) && value.made === 'SubResource' ? tres.pieces.get(String(value.given[0])) ?? null : null;
}
export function fileOf(tres: Tres, value: Value | undefined): string | null {
	return isMade(value) && value.made === 'ExtResource' ? tres.files.get(String(value.given[0]))?.path ?? null : null;
}
/** `res://maps/rock.png` is called `rock.png`. */
export const lastName = (path: string): string => path.split(/[/\\]/).at(-1)!;
