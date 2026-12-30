/**
 * Formulas follow the cells they count with, as in Excel: when cells are cut and pasted somewhere else, and when
 * the first or last row of what a sum covers is deleted. Otherwise the sum would go on without them and nobody
 * would notice, or show #REF!.
 */
import { cellKey, heads, renderFormula, type CellVersion, type Expr, type Ref, type SheetSnapshot, type WorkbookSnapshot } from './formula';
import type { Change } from './model';

type Range = Expr & { type: 'range' };
interface Follow { ref?: (ref: Ref) => Ref; range: (range: Range) => Range }
/** The same expression comes back when nothing in it changes. */
function inside(expr: Expr, follow: Follow): Expr {
	switch (expr.type) {
		case 'ref': return follow.ref?.(expr) ?? expr;
		case 'range': return follow.range(expr);
		case 'unary': { const value = inside(expr.value, follow); return value === expr.value ? expr : { ...expr, value }; }
		case 'binary': { const left = inside(expr.left, follow), right = inside(expr.right, follow); return left === expr.left && right === expr.right ? expr : { ...expr, left, right }; }
		case 'call': { const args = expr.args.map((arg) => inside(arg, follow)); return args.every((arg, i) => arg === expr.args[i]) ? expr : { ...expr, args }; }
		default: return expr;
	}
}
/** The cells whose formula has to change, by sheet. */
export type Followed = Map<string, Change[]>;
function through(book: WorkbookSnapshot, follow: Follow): Followed {
	const found: Followed = new Map();
	for (const sheet of book.sheets) {
		const rows = new Set(sheet.rows.map(({ id }) => id)), columns = new Set(sheet.columns.map(({ id }) => id)), list: Change[] = [];
		for (const [cell, all] of Object.entries(sheet.cells)) {
			const versions = heads(all), [row, column] = cell.split('|');
			if (versions.length !== 1 || !versions[0].expression || !rows.has(row) || !columns.has(column)) continue;
			const version: CellVersion = versions[0], expression = inside(version.expression!, follow);
			if (expression === version.expression) continue;
			const input = renderFormula(expression, book, sheet.id);
			// `imported` with a power in it would be read from its text once more.
			list.push({ row, column, input, keep: { expression, ...(version.cached === undefined ? {} : { cached: version.cached }), ...(version.imported && !input.includes('^') ? { imported: true } : {}) } });
		}
		if (list.length) found.set(sheet.id, list);
	}
	return found;
}
interface Place { sheet: string; row: string; column: string }
const at = (sheet: SheetSnapshot) => ({ rows: new Map(sheet.rows.map(({ id }, i) => [id, i])), columns: new Map(sheet.columns.map(({ id }, i) => [id, i])) });

/** `from[i]` has moved to `to[i]`. */
export function followMove(book: WorkbookSnapshot, sheetId: string, from: { row: string; column: string }[], to: Place[]): Followed {
	const sheet = book.sheets.find(({ id }) => id === sheetId);
	if (!sheet) return new Map();
	const moved = new Map(from.map((cell, i) => [cellKey(cell.row, cell.column), to[i]])), places = at(sheet);
	const target = (ref: Ref) => (ref.sheet === sheetId ? moved.get(cellKey(ref.row, ref.column)) : undefined);
	const ref = (one: Ref): Ref => { const there = target(one); return there ? { ...one, ...there } : one; };
	return through(book, {
		ref,
		range(range) {
			if (range.whole || range.from.sheet !== sheetId) return range;
			const first = target(range.from), last = target(range.to);
			if (first && last) return first.sheet === last.sheet ? { ...range, from: ref(range.from), to: ref(range.to) } : range;
			const a = { r: places.rows.get(range.from.row), c: places.columns.get(range.from.column) }, b = { r: places.rows.get(range.to.row), c: places.columns.get(range.to.column) };
			if (a.r === undefined || a.c === undefined || b.r === undefined || b.c === undefined || !(first || last)) return range;
			// One whole edge moved in its own direction: the range grows or shrinks with it.
			const slide = (corner: Ref, other: Ref, upright: boolean): Ref | null => {
				const line = upright ? sheet.columns.slice(Math.min(a.c!, b.c!), Math.max(a.c!, b.c!) + 1) : sheet.rows.slice(Math.min(a.r!, b.r!), Math.max(a.r!, b.r!) + 1);
				let goal: string | undefined;
				for (const { id } of line) {
					const there = moved.get(upright ? cellKey(corner.row, id) : cellKey(id, corner.column));
					if (!there || there.sheet !== sheetId || (upright ? there.column : there.row) !== id) return null;
					goal = upright ? there.row : there.column;
				}
				const kind = upright ? places.rows : places.columns, own = upright ? 'row' : 'column', here = kind.get(corner[own])!, rest = kind.get(other[own])!, next = kind.get(goal!)!;
				// It must not jump over the other edge.
				return here === rest || Math.sign(next - rest) !== Math.sign(here - rest) ? null : { ...corner, [own]: goal };
			};
			if (last) { const end = slide(range.to, range.from, true) ?? slide(range.to, range.from, false); return end ? { ...range, to: end } : range; }
			const start = slide(range.from, range.to, true) ?? slide(range.from, range.to, false);
			return start ? { ...range, from: start } : range;
		}
	});
}
/** This row or column is about to go: a range that begins or ends there gets one shorter. */
export function followRemoval(book: WorkbookSnapshot, sheetId: string, kind: 'rows' | 'columns', id: string): Followed {
	const sheet = book.sheets.find((one) => one.id === sheetId), own = kind === 'rows' ? 'row' : 'column';
	if (!sheet) return new Map();
	const places = at(sheet)[kind];
	return through(book, {
		range(range) {
			if (range.from.sheet !== sheetId || range.to.sheet !== sheetId || (range.whole && range.whole !== kind) || (range.from[own] === id) === (range.to[own] === id)) return range;
			const [gone, stays] = range.from[own] === id ? [range.from, range.to] : [range.to, range.from], here = places.get(gone[own]), rest = places.get(stays[own]);
			if (here === undefined || rest === undefined) return range;
			const next = { ...gone, [own]: sheet[kind][here + Math.sign(rest - here)].id };
			return gone === range.from ? { ...range, from: next } : { ...range, to: next };
		}
	});
}
