/**
 * After cells were cut and pasted a formula may show another number: one was pulled out of a sum, or joined another.
 * Excel lets people find that out by chance. Here they are told which formulas it is. The workbook is calculated as it
 * was and as it is right after, in the worker and by the same clock, so nothing anybody types meanwhile is mixed in.
 */
import { calculate, type Calculation } from './calculate';
import { named, type Place } from './follow';
import { cellKey, heads, type Expr } from './formula';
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
	const filled = ({ sheet, row, column }: Place) => heads(before.sheets.find(({ id }) => id === sheet)?.cells[cellKey(row, column)] ?? []).some(({ input }) => input !== '');
	// Written over: whatever counted that number shows another one now, as one expects. What lost a number that went away still counts.
	const over = to.some((place) => !moved.has(keyOf(place)) && filled(place)), left = over ? from.filter(filled) : [];
	const home = before.sheets.find(({ id }) => id === from[0]?.sheet), rows = new Map(home?.rows.map(({ id }, i) => [id, i])), columns = new Map(home?.columns.map(({ id }, i) => [id, i]));
	const between = (places: Map<string, number>, id: string, a: string, b: string) => { const at = places.get(id) ?? NaN, one = places.get(a) ?? NaN, two = places.get(b) ?? NaN; return at >= Math.min(one, two) && at <= Math.max(one, two); };
	const reads = (expr: Expr) => [...named(expr)].some((part) => { const [a, b] = part.type === 'range' ? [part.from, part.to] : [part, part], whole = part.type === 'range' ? part.whole : undefined; return a.sheet === home?.id && left.some(({ row, column }) => (whole === 'columns' || between(rows, row, a.row, b.row)) && (whole === 'rows' || between(columns, column, a.column, b.column))); });
	const was = calculate(before, now, luck), is = calculate(after, now, luck);
	for (const sheet of before.sheets) for (const [cell, all] of Object.entries(sheet.cells)) {
		const versions = heads(all), key = `${sheet.id}/${cell}`, went = moved.get(key), [row, column] = cell.split('|'), expression = versions[0]?.expression;
		if (versions.length !== 1 || !expression || (targets.has(key) && !went) || (went && placed(expression)) || (over && !reads(expression))) continue;
		const place = went ?? { sheet: sheet.id, row, column };
		if (!alike(result(was, key), result(is, keyOf(place)))) found.push(place);
	}
	return found;
}
