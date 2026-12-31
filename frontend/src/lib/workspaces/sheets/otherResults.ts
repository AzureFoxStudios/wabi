/**
 * After cells were cut and pasted a formula may show another number: one was pulled out of a sum, or joined another.
 * Excel lets people find that out by chance. Here they are told which formulas it is. The workbook is calculated as it
 * was and as it is right after, in the worker and by the same clock, so nothing anybody types meanwhile is mixed in.
 */
import { calculate, type Calculation } from './calculate';
import type { Place } from './follow';
import { cellKey, heads, type Expr, type WorkbookSnapshot } from './formula';
import type { Move } from './moves';

const keyOf = ({ sheet, row, column }: Place) => `${sheet}/${cellKey(row, column)}`;
const result = (found: Calculation, key: string): unknown => found.errors[key] ?? found.values[key] ?? null;
/** RAND throws the same dice both times. */
const luck = () => 0.5;
const alike = (a: unknown, b: unknown) => a === b || (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b)));
/** These say where a formula stands, so they change when it moves. */
const placed = (expr: Expr): boolean => expr.type === 'call' ? ['ROW', 'COLUMN'].includes(expr.name) || expr.args.some(placed) : expr.type === 'binary' ? placed(expr.left) || placed(expr.right) : expr.type === 'unary' && placed(expr.value);

/** The formulas that show something else because of the move, by the place they stand in now. */
export function otherResults({ before, after, from, to }: Move, now = new Date()): Place[] {
	const moved = new Map(from.map((place, i) => [keyOf(place), to[i]])), targets = new Set(to.map(keyOf)), found: Place[] = [];
	const at = ({ sheet, row, column }: Place) => heads(before.sheets.find(({ id }) => id === sheet)?.cells[cellKey(row, column)] ?? []).filter(({ input }) => input !== '');
	const over = to.flatMap((place, i) => (!moved.has(keyOf(place)) && at(place).length ? [{ place, comes: at(from[i]) }] : []));
	/** The workbook as it was, only that the cells which were written over are empty or hold already what comes. */
	const without = (holds: boolean): WorkbookSnapshot => ({ sheets: before.sheets.map((sheet) => {
		const cells = { ...sheet.cells };
		for (const { place, comes } of over) if (place.sheet === sheet.id) { const cell = cellKey(place.row, place.column); cells[cell] = holds ? comes.map((version) => ({ ...version, cell, parents: [] })) : []; }
		return { ...sheet, cells };
	}) });
	// Whatever counted a number that is written over shows another one, as one expects. That's no news, and neither is what follows from it.
	const was = [before, ...(over.length ? [without(false), without(true)] : [])].map((book) => calculate(book, now, luck)), is = calculate(after, now, luck);
	for (const sheet of before.sheets) for (const [cell, all] of Object.entries(sheet.cells)) {
		const versions = heads(all), key = `${sheet.id}/${cell}`, went = moved.get(key), [row, column] = cell.split('|'), expression = versions[0]?.expression;
		if (versions.length !== 1 || !expression || (targets.has(key) && !went) || (went && placed(expression))) continue;
		const place = went ?? { sheet: sheet.id, row, column }, shows = result(is, keyOf(place));
		// A circle is news even where writing over the cell would have made it as well.
		const known = shows === '#CYCLE!' ? was.slice(0, 1) : was;
		if (!known.some((then) => alike(result(then, key), shows))) found.push(place);
	}
	return found;
}
