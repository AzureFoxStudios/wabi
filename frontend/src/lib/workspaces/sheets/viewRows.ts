/**
 * Sorting and filtering change only what one person sees: the rows keep their numbers. So whatever is
 * picked in such a view has to be written down with the numbers of the sheet, row by row if need be.
 */
import { columnName, type Scalar } from './formula';
import { callAt } from './autocomplete';

/** More pieces than this make a formula nobody can read, and the longest formula holds little more. */
export const MOST_PIECES = 100;

/** Row numbers (from 0) as stretches that lie next to each other in the sheet: 4, 1, 2 becomes 1–2 and 4. */
export function stretches(rows: number[]): [number, number][] {
	const list: [number, number][] = [];
	for (const row of [...new Set(rows)].sort((a, b) => a - b)) {
		const last = list[list.length - 1];
		if (last && last[1] === row - 1) last[1] = row;
		else list.push([row, row]);
	}
	return list;
}

/** "B2:B4,B7": exactly these rows of the columns from `c0` to `c1`. */
export function references(rows: number[], c0: number, c1: number): string {
	const cell = (row: number, column: number) => `${columnName(column)}${row + 1}`;
	return stretches(rows).map(([from, to]) => (from === to && c0 === c1 ? cell(from, c0) : `${cell(from, c0)}:${cell(to, c1)}`)).join(',');
}

const ANY_NUMBER = new Set(['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'COUNTA', 'PRODUCT', 'MEDIAN', 'MODE', 'STDEV', 'AND', 'OR', 'XOR', 'CONCAT']);
/**
 * Whether several ranges may stand from `start` to `end` of the formula: SUM takes any number, VLOOKUP does not,
 * and in SUM(2*A1,A3) only the first one would be doubled.
 */
export function takesSeveral(text: string, start: number, end = start): boolean {
	const call = callAt(text, start);
	return !!call && /[(,]\s*$/.test(text.slice(0, start)) && /^\s*(?:[,)]|$)/.test(text.slice(end)) && (ANY_NUMBER.has(call.name) || (call.name === 'TEXTJOIN' && call.argIndex >= 2));
}

export interface SortKey { value: Scalar | undefined; failed: boolean }
const words = new Intl.Collator(undefined, { numeric: true });
const KIND = (key: SortKey) => (key.failed ? 3 : typeof key.value === 'number' ? 0 : typeof key.value === 'string' ? 1 : 2);
const nothing = ({ value, failed }: SortKey) => !failed && (value === undefined || value === null || value === '');

/**
 * Numbers by size, then text, then yes/no, then errors; the other way round when `down`. Empty cells come
 * last both ways, and equal rows stay in the order of the sheet.
 */
export function sortRows<T>(rows: readonly T[], keyOf: (row: T) => SortKey, down: boolean): T[] {
	const keyed = rows.map((row) => ({ row, key: keyOf(row) }));
	keyed.sort((x, y) => {
		const a = x.key, b = y.key;
		if (nothing(a) || nothing(b)) return Number(nothing(a)) - Number(nothing(b));
		const order = KIND(a) - KIND(b) || (a.failed ? 0 : typeof a.value === 'string' ? words.compare(a.value, b.value as string) : Number(a.value) - Number(b.value));
		return down ? -order : order;
	});
	return keyed.map(({ row }) => row);
}
