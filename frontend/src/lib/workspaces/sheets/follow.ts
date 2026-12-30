/**
 * Formulas follow the cells they count with: when cells are cut and pasted somewhere else or the first or last row
 * of what a sum covers is deleted, as in Excel, and when somebody keeps a sort order for everybody. Otherwise the sum would go on without them and nobody
 * would notice, or show #REF!.
 */
import { cellKey, heads, renderFormula, type CellVersion, type Expr, type Ref, type SheetSnapshot, type WorkbookSnapshot } from './formula';
import type { Change } from './model';

type Range = Expr & { type: 'range' };
interface Place { sheet: string; row: string; column: string }
/** `home`: the cell the formula stands in. */
interface Follow { ref?: (ref: Ref) => Ref; range: (range: Range, home: Place) => Range }
/** The same expression comes back when nothing in it changes. */
function inside(expr: Expr, follow: Follow, home: Place): Expr {
	switch (expr.type) {
		case 'ref': return follow.ref?.(expr) ?? expr;
		case 'range': return follow.range(expr, home);
		case 'unary': { const value = inside(expr.value, follow, home); return value === expr.value ? expr : { ...expr, value }; }
		case 'binary': { const left = inside(expr.left, follow, home), right = inside(expr.right, follow, home); return left === expr.left && right === expr.right ? expr : { ...expr, left, right }; }
		case 'call': { const args = expr.args.map((arg) => inside(arg, follow, home)); return args.every((arg, i) => arg === expr.args[i]) ? expr : { ...expr, args }; }
		default: return expr;
	}
}
/** The cells whose formula has to change, by sheet. */
export type Followed = Map<string, Change[]>;
/** `then`: how the workbook stands when the changes go in. It names the cells. */
function through(book: WorkbookSnapshot, follow: Follow, then = book): Followed {
	const found: Followed = new Map();
	for (const sheet of book.sheets) {
		const rows = new Set(sheet.rows.map(({ id }) => id)), columns = new Set(sheet.columns.map(({ id }) => id)), list: Change[] = [];
		for (const [cell, all] of Object.entries(sheet.cells)) {
			const versions = heads(all), [row, column] = cell.split('|');
			if (versions.length !== 1 || !versions[0].expression || !rows.has(row) || !columns.has(column)) continue;
			const version: CellVersion = versions[0], expression = inside(version.expression!, follow, { sheet: sheet.id, row, column });
			if (expression === version.expression) continue;
			const input = renderFormula(expression, then, sheet.id);
			// `imported` with a power in it would be read from its text once more.
			list.push({ row, column, input, keep: { expression, ...(version.cached === undefined ? {} : { cached: version.cached }), ...(version.imported && !input.includes('^') ? { imported: true } : {}) } });
		}
		if (list.length) found.set(sheet.id, list);
	}
	return found;
}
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
/**
 * The rows are about to lie in the order `ids`. A sum over several rows goes on covering the same ones, as long as
 * they still lie side by side; otherwise it keeps its place, as in Excel. A running total (B$1:B7 in row 7) covers
 * what then stands above it.
 */
export function followOrder(book: WorkbookSnapshot, sheetId: string, ids: string[]): Followed {
	const sheet = book.sheets.find(({ id }) => id === sheetId), before = sheet && at(sheet).rows;
	// Rows that came or went in between: `reorderRows` says so.
	if (!sheet || !before || ids.length !== before.size || ids.some((id) => !before.has(id))) return new Map();
	const after = new Map(ids.map((id, i) => [id, i]));
	const then = { ...book, sheets: book.sheets.map((one) => (one === sheet ? { ...one, rows: ids.map((id) => one.rows[before.get(id)!]) } : one)) };
	/** Where the rows from one place to another end up; sums over the same rows ask only once. */
	const known = new Map<string, [number, number]>();
	const spread = (low: number, high: number) => {
		const key = `${low}|${high}`;
		let found = known.get(key);
		if (!found) {
			found = [Infinity, -1];
			for (const { id } of sheet.rows.slice(low, high + 1)) { const place = after.get(id)!; found = [Math.min(found[0], place), Math.max(found[1], place)]; }
			known.set(key, found);
		}
		return found;
	};
	return through(book, {
		range(range, home) {
			const { from, to } = range, a = before.get(from.row), b = before.get(to.row);
			if (range.whole === 'columns' || from.sheet !== sheetId || to.sheet !== sheetId || a === undefined || b === undefined) return range;
			const own = (corner: Ref, other: Ref) => home.sheet === sheetId && corner.row === home.row && !corner.absoluteRow && other.absoluteRow;
			let first = ids[a], last = ids[b];
			if (own(to, from)) last = to.row;
			else if (own(from, to)) first = from.row;
			// Within one row it travels with that row, as a single cell does.
			else if (a === b) return range;
			else {
				const [low, high] = spread(Math.min(a, b), Math.max(a, b));
				if (high - low === Math.abs(b - a)) [first, last] = a < b ? [ids[low], ids[high]] : [ids[high], ids[low]];
			}
			return first === from.row && last === to.row ? range : { ...range, from: { ...from, row: first }, to: { ...to, row: last } };
		}
	}, then);
}
