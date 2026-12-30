/**
 * What a value means in a sheet: how it becomes a number, a text or a yes/no, when two values are
 * equal, how a number is rounded, and what a condition such as "<5" or "App*" lets through.
 * Nothing in here knows about cells. The rules are Excel's; answerTable.ts holds the proof.
 */
import type { Scalar } from './formula';
import { FormulaError } from './formula';
import { hasWildcard, parseNumberText, writtenDay, wildcardMatch } from './formulaFunctions';
import { TINY, numberText, sameNumber, seen } from './numbers';

/** An error inside a range. Excel lets some functions step over it, so it is kept as an item. */
export class Fault {
	constructor(readonly code: string) {}
}
export type Item = Scalar | Fault;

/** Excel's own errors: IFERROR catches them. All others (#CYCLE!, #LIMIT!, ...) are Wabi's and always show. */
export const EXCEL_ERRORS = new Set(['#VALUE!', '#DIV/0!', '#N/A', '#NUM!', '#NAME?', '#REF!', '#NULL!', '#SPILL!', '#CALC!']);

export const fail = (code: string): never => {
	throw new FormulaError(code);
};

/* ---- Numbers ---- */

export function finite(x: number) {
	return Number.isFinite(x) ? x : fail('#NUM!');
}

/** 1-0.9-0.1 is nothing, not -0.00000000000000003. */
export function add(a: number, b: number) {
	const sum = finite(a + b);
	return sum !== 0 && Math.abs(sum) <= Math.max(Math.abs(a), Math.abs(b)) * TINY && !(Number.isInteger(a) && Number.isInteger(b)) ? 0 : sum;
}

/** A sum that remembers what each step rounded away, so ten thousand cents still add up. */
export class Sum {
	private total = 0;
	private lost = 0;
	private largest = 0;
	count = 0;
	add(x: number) {
		const next = this.total + x;
		this.lost += Math.abs(this.total) >= Math.abs(x) ? this.total - next + x : x - next + this.total;
		this.total = next;
		this.largest = Math.max(this.largest, Math.abs(x));
		this.count++;
	}
	get value() {
		const sum = finite(this.total + this.lost);
		return sum !== 0 && Math.abs(sum) <= this.largest * TINY && !Number.isInteger(sum) ? 0 : sum;
	}
}

/** (0.1+0.7)*10 is 8, so INT of it is 8 too. */
export const floor = (x: number) => Math.floor(Number.isInteger(x) ? x : seen(x));

export function remainder(n: number, d: number) {
	if (d === 0) return fail('#DIV/0!');
	if (Number.isInteger(n) && Number.isInteger(d)) {
		const rest = n % d;
		return rest !== 0 && rest < 0 !== d < 0 ? rest + d : rest;
	}
	return add(n, -d * floor(finite(n / d)));
}

export function power(base: number, exponent: number) {
	if (base === 0 && exponent === 0) return fail('#NUM!');
	if (base === 0 && exponent < 0) return fail('#DIV/0!');
	return finite(base ** exponent);
}

/* ---- One kind of value turned into another ---- */

/** A number for calculating with. Text counts when it reads as a number; empty text does not. */
export function number(value: Scalar): number {
	if (typeof value === 'number') return value;
	if (value === null) return 0;
	if (typeof value === 'boolean') return value ? 1 : 0;
	const read = parseNumberText(value);
	return read === null || !Number.isFinite(read) ? fail('#VALUE!') : read;
}

/** "1,200", "50%", "$5" and "2024-06-05" are numbers, as in Excel. "00123" is a code, (1) a mark beside a name, and a card or parcel has more digits than a number keeps. */
export function typedNumber(typed: string): number | null {
	return /^\s*(?:[+-]?0\d(?!:[0-5]\d)|\(\d{1,3}\)\s*$)/.test(typed) || typed.replace(/\D/g, '').length > 15 ? null : parseNumberText(typed);
}

export const text = (value: Scalar) =>
	typeof value === 'string' ? value : value === null ? '' : typeof value === 'number' ? numberText(value) : value ? 'TRUE' : 'FALSE';

/** A yes/no: 0 is no, other numbers are yes, and of all texts only TRUE and FALSE mean something. */
export function truth(value: Scalar): boolean {
	if (typeof value === 'boolean') return value;
	if (typeof value === 'number') return value !== 0;
	if (value === null) return false;
	const word = value.trim().toUpperCase();
	return word === 'TRUE' ? true : word === 'FALSE' ? false : fail('#VALUE!');
}

/* ---- Comparing ---- */

const alphabet = new Intl.Collator('en', { sensitivity: 'accent' });

/** Text without its capitals: "Apple", "APPLE" and "apple" are one. */
export const plain = (value: string) => value.toLowerCase();

function compareText(a: string, b: string) {
	if (a === b) return 0;
	const x = plain(a), y = plain(b);
	return x === y ? 0 : alphabet.compare(x, y) || (x < y ? -1 : 1);
}

const RANK = { number: 0, string: 1, boolean: 2 } as Record<string, number>;

/**
 * Below 0, 0 or above 0. An empty cell equals "", 0 and FALSE, whichever it stands next to.
 * Numbers come before text, text before yes/no.
 */
export function compare(a: Scalar, b: Scalar): number {
	if (a === null && b === null) return 0;
	if (a === null) a = typeof b === 'string' ? '' : typeof b === 'number' ? 0 : false;
	if (b === null) b = typeof a === 'string' ? '' : typeof a === 'number' ? 0 : false;
	if (typeof a !== typeof b) return RANK[typeof a] - RANK[typeof b];
	if (typeof a === 'string') return compareText(a, b as string);
	if (typeof a === 'number') return sameNumber(a, b as number) ? 0 : a - (b as number);
	return Number(a) - Number(b);
}

/** Lookups never mix kinds: the text "5" is not the number 5, and an empty cell is nothing at all. */
export const sameKind = (item: Item, target: Scalar): item is Exclude<Scalar, null> =>
	item !== null && !(item instanceof Fault) && typeof item === typeof target;

/* ---- What to look for ---- */

/**
 * One value to look for in a range. `exact` marks what an index can find without reading every cell:
 * the value itself, and for conditions also text that reads as that number.
 */
export interface Wanted {
	test: (item: Item) => boolean;
	exact?: { value: Exclude<Scalar, null>; textNumbers: boolean };
}

/** An exact match for MATCH, VLOOKUP and XLOOKUP. */
export function lookedFor(target: Exclude<Scalar, null>, wild: boolean): Wanted {
	if (wild && typeof target === 'string' && hasWildcard(target)) {
		const pattern = plain(target), [, before, word, after] = /^(\*?)([^*?~]*)(\*?)$/.exec(pattern) ?? [];
		// "App*" and "*app*" are what people write, often in every row of a long list.
		if (word) {
			const has = before ? (after ? (one: string) => one.includes(word) : (one: string) => one.endsWith(word)) : (one: string) => one.startsWith(word);
			return { test: (item) => typeof item === 'string' && has(plain(item)) };
		}
		return { test: (item) => typeof item === 'string' && wildcardMatch(pattern, plain(item)) };
	}
	return { test: (item) => sameKind(item, target) && compare(item, target) === 0, exact: { value: target, textNumbers: false } };
}

/** The condition of COUNTIF, SUMIF and their relatives. */
export function condition(expected: Scalar): Wanted {
	if (expected === null) expected = 0;
	if (typeof expected === 'boolean') return { test: (item) => item === expected, exact: { value: expected, textNumbers: false } };
	if (typeof expected === 'number') return numberCondition('=', expected);
	const [, sign = '', rest] = /^(<>|>=|<=|>|<|=)?([^]*)$/.exec(expected)!;
	const op = sign || '=';
	if (rest === '') {
		if (sign === '') return { test: (item) => item === null || item === '' };
		if (sign === '=') return { test: (item) => item === null };
		if (sign === '<>') return { test: (item) => item !== null };
		return { test: () => false };
	}
	const value = parseNumberText(rest);
	if (value !== null && Number.isFinite(value)) return numberCondition(op, value);
	// ">=30/12/2026" means that day, however the cells show it. 3/4/2026 is a day in March or in April, and a sum that guesses would be wrong for half of us.
	const day = writtenDay(rest);
	if (typeof day === 'number') {
		const that = numberCondition(op === '<>' ? '=' : op, day);
		if (op !== '=' && op !== '<>') return that;
		// In a list from a CSV file the day is a text, written the same way or not at all.
		const same = lookedFor(rest, false), either = (item: Item) => that.test(item) || same.test(item);
		return { test: op === '=' ? either : (item) => !either(item) };
	}
	if (day === 'either' && op !== '=' && op !== '<>') return fail('#VALUE!');
	const word = rest.trim().toUpperCase();
	if (word === 'TRUE' || word === 'FALSE') {
		const yes = word === 'TRUE';
		if (op === '=') return { test: (item) => item === yes, exact: { value: yes, textNumbers: false } };
		if (op === '<>') return { test: (item) => item !== yes };
		return { test: (item) => typeof item === 'boolean' && holds(op, compare(item, yes)) };
	}
	if (EXCEL_ERRORS.has(word) && (op === '=' || op === '<>')) {
		return { test: (item) => (item instanceof Fault && item.code === word) === (op === '=') };
	}
	if (op === '=' || op === '<>') {
		const like = lookedFor(rest, true);
		return op === '=' ? like : { test: (item) => !like.test(item) };
	}
	return { test: (item) => typeof item === 'string' && holds(op, compareText(item, rest)) };
}

function numberCondition(op: string, value: number): Wanted {
	const equal = (item: Item) => {
		if (typeof item === 'number') return sameNumber(item, value);
		if (typeof item !== 'string') return false;
		const read = parseNumberText(item);
		return read !== null && sameNumber(read, value);
	};
	if (op === '=') return { test: equal, exact: { value, textNumbers: true } };
	if (op === '<>') return { test: (item) => !equal(item) };
	return { test: (item) => typeof item === 'number' && holds(op, sameNumber(item, value) ? 0 : item - value) };
}

/** Does `a op b` hold, given the outcome of comparing a with b? */
export function holds(op: string, order: number): boolean {
	switch (op) {
		case '=': return order === 0;
		case '<>': return order !== 0;
		case '<': return order < 0;
		case '>': return order > 0;
		case '<=': return order <= 0;
		case '>=': return order >= 0;
		default: return fail('#UNSUPPORTED!');
	}
}
