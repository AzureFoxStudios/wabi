/**
 * After cells were cut and pasted no formula should show another number. Where one does, the person is told, and
 * doesn't find it out by chance: a sum may have lost a number that was pulled out of it, as it would in Excel.
 */
import type { Calculation } from './calculate';
import { cellKey, heads, type Expr, type WorkbookSnapshot } from './formula';

interface Place { sheet: string; row: string; column: string }
/** What each formula showed, by the place it stands in after the move. */
export type Shown = Map<string, { place: Place; result: unknown }>;

/** These give something else each time, or once a day. */
const RESTLESS = new Set(['RAND', 'RANDBETWEEN', 'RANDARRAY', 'NOW', 'TODAY', 'ROW', 'COLUMN']);
const restless = (expr: Expr): boolean => expr.type === 'call' ? RESTLESS.has(expr.name) || expr.args.some(restless) : expr.type === 'binary' ? restless(expr.left) || restless(expr.right) : expr.type === 'unary' && restless(expr.value);
const keyOf = ({ sheet, row, column }: Place) => `${sheet}/${cellKey(row, column)}`;
const result = (found: Calculation, key: string): unknown => found.errors[key] ?? found.values[key] ?? null;

/**
 * Null when something is written over on the way: then other results are what one expects.
 * `found`: the results for this very workbook.
 */
export function shownBefore(book: WorkbookSnapshot, found: Calculation, from: Place[], to: Place[]): Shown | null {
	const moved = new Map(from.map((place, i) => [keyOf(place), to[i]])), targets = new Set(to.map(keyOf)), shown: Shown = new Map();
	for (const sheet of book.sheets) for (const [cell, all] of Object.entries(sheet.cells)) {
		const versions = heads(all), key = `${sheet.id}/${cell}`, [row, column] = cell.split('|');
		if (targets.has(key) && !moved.has(key) && versions.some(({ input }) => input !== '')) return null;
		if (versions.length !== 1 || !versions[0].expression || restless(versions[0].expression)) continue;
		const place = moved.get(key) ?? { sheet: sheet.id, row, column };
		shown.set(keyOf(place), { place, result: result(found, key) });
	}
	return shown;
}
const alike = (a: unknown, b: unknown) => a === b || (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b)));
/** The formulas that show something else now. */
export function otherResults(shown: Shown, found: Calculation): Place[] {
	return [...shown].filter(([key, was]) => !alike(was.result, result(found, key))).map(([, { place }]) => place);
}
