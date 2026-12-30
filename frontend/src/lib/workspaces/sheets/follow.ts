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
/** `apart`: formulas over several cells that no longer lie side by side, so they can't follow and count something else. */
export interface Follows { formulas: Followed; apart: Place[] }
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
/** The cells of a sheet somebody filled, also where two people wrote at once. */
const filledIn = (sheet: SheetSnapshot | undefined) => new Set(Object.entries(sheet?.cells ?? {}).filter(([, all]) => heads(all).some(({ input }) => input !== '')).map(([cell]) => cell));
const at = (sheet: SheetSnapshot) => ({ rows: new Map(sheet.rows.map(({ id }, i) => [id, i])), columns: new Map(sheet.columns.map(({ id }, i) => [id, i])) });

/** `from[i]` has moved to `to[i]`. `before`: the workbook as it stood until then. */
export function followMove(book: WorkbookSnapshot, sheetId: string, from: { row: string; column: string }[], to: Place[], before = book): Follows {
	const sheet = book.sheets.find(({ id }) => id === sheetId), goal = book.sheets.find(({ id }) => id === to[0]?.sheet), apart: Place[] = [];
	if (!sheet || !goal) return { formulas: new Map(), apart };
	const moved = new Map(from.map((cell, i) => [cellKey(cell.row, cell.column), to[i]])), source = new Map(from.map((cell, i) => [cellKey(to[i].row, to[i].column), cellKey(cell.row, cell.column)]));
	const same = goal === sheet, places = at(sheet), there = same ? places : at(goal);
	const filled = filledIn(before.sheets.find(({ id }) => id === sheetId)), around = same ? filled : filledIn(before.sheets.find(({ id }) => id === goal.id));
	const target = (ref: Ref) => (ref.sheet === sheetId ? moved.get(cellKey(ref.row, ref.column)) : undefined);
	const ref = (one: Ref): Ref => { const place = target(one); return place ? { ...one, ...place } : one; };
	/** The cells from one corner to the other, and the way to ask for one. */
	const block = (on: SheetSnapshot, where: ReturnType<typeof at>, a: Ref, b: Ref) => {
		const [r0, r1] = [where.rows.get(a.row)!, where.rows.get(b.row)!].sort((x, y) => x - y), [c0, c1] = [where.columns.get(a.column)!, where.columns.get(b.column)!].sort((x, y) => x - y);
		const columns = on.columns.slice(c0, c1 + 1);
		return { cells: on.rows.slice(r0, r1 + 1).flatMap(({ id }) => columns.map((column) => cellKey(id, column.id))), holds: (row: string, column: string) => { const r = where.rows.get(row)!, c = where.columns.get(column)!; return r >= r0 && r <= r1 && c >= c0 && c <= c1; } };
	};
	/** Whether the range counts with what it counted with, nothing less and nothing more. */
	const holdsTheSame = (old: Range, next: Range) => {
		const was = block(sheet, places, old.from, old.to), is = block(goal, there, next.from, next.to), own = new Set(was.cells);
		for (const cell of was.cells) {
			if (!filled.has(cell)) continue;
			const place = moved.get(cell), [row, column] = cell.split('|');
			if (place ? !is.holds(place.row, place.column) : !same || (!source.has(cell) && !is.holds(row, column))) return false;
		}
		return is.cells.every((cell) => {
			const came = source.get(cell);
			if (came !== undefined) return own.has(came) || !filled.has(came);
			return !around.has(cell) || (same && (moved.has(cell) || own.has(cell)));
		});
	};
	const formulas = through(book, {
		ref,
		range(range, home) {
			if (range.whole || range.from.sheet !== sheetId || range.to.sheet !== sheetId) return range;
			const first = target(range.from), last = target(range.to);
			const a = { r: places.rows.get(range.from.row), c: places.columns.get(range.from.column) }, b = { r: places.rows.get(range.to.row), c: places.columns.get(range.to.column) };
			if (a.r === undefined || a.c === undefined || b.r === undefined || b.c === undefined || !(first || last)) return range;
			if (first && last) {
				// In a sorted view the first cell need not be the first one any more.
				const went = block(sheet, places, range.from, range.to).cells.flatMap((cell) => moved.get(cell) ?? []), rows = went.map(({ row }) => there.rows.get(row)!), columns = went.map(({ column }) => there.columns.get(column)!);
				const span = (list: number[], turned: boolean) => { const ends = [list.reduce((x, y) => Math.min(x, y)), list.reduce((x, y) => Math.max(x, y))]; return turned ? ends.reverse() : ends; };
				const [r0, r1] = span(rows, a.r > b.r), [c0, c1] = span(columns, a.c > b.c), corner = (old: Ref, r: number, c: number): Ref => ({ ...old, sheet: goal.id, row: goal.rows[r].id, column: goal.columns[c].id });
				const next = { ...range, from: corner(range.from, r0, c0), to: corner(range.to, r1, c1) };
				if (holdsTheSame(range, next)) return next;
				// All of it went, but in a sorted or filtered view it lands on rows that don't lie side by side.
				if (block(sheet, places, range.from, range.to).cells.every((cell) => moved.has(cell) || !filled.has(cell))) apart.push(home);
				return range;
			}
			// One whole edge moved in its own direction: the range grows or shrinks with it.
			const slide = (corner: Ref, other: Ref, upright: boolean): Ref | null => {
				const line = upright ? sheet.columns.slice(Math.min(a.c!, b.c!), Math.max(a.c!, b.c!) + 1) : sheet.rows.slice(Math.min(a.r!, b.r!), Math.max(a.r!, b.r!) + 1);
				let goal: string | undefined;
				for (const { id } of line) {
					const place = moved.get(upright ? cellKey(corner.row, id) : cellKey(id, corner.column));
					if (!place || place.sheet !== sheetId || (upright ? place.column : place.row) !== id) return null;
					goal = upright ? place.row : place.column;
				}
				const kind = upright ? places.rows : places.columns, own = upright ? 'row' : 'column', here = kind.get(corner[own])!, rest = kind.get(other[own])!, next = kind.get(goal!)!;
				// It must not jump over the other edge.
				return here === rest || Math.sign(next - rest) !== Math.sign(here - rest) ? null : { ...corner, [own]: goal };
			};
			const edge = last ? slide(range.to, range.from, true) ?? slide(range.to, range.from, false) : slide(range.from, range.to, true) ?? slide(range.from, range.to, false);
			if (!edge) return range;
			// Excel lets it grow and shrink whatever lies in between. Here nothing falls out of a sum unseen, and nothing foreign gets in.
			const next = last ? { ...range, to: edge } : { ...range, from: edge };
			return holdsTheSame(range, next) ? next : range;
		}
	});
	return { formulas, apart };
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
 * nothing else has come between them; empty rows don't matter. Otherwise it keeps its place, as in Excel, and is in
 * `apart`. A running total (B$1:B7 in row 7) covers what then stands above it.
 */
export function followOrder(book: WorkbookSnapshot, sheetId: string, ids: string[]): Follows {
	const sheet = book.sheets.find(({ id }) => id === sheetId), before = sheet && at(sheet).rows;
	// Rows that came or went in between: `reorderRows` says so.
	if (!sheet || !before || ids.length !== before.size || ids.some((id) => !before.has(id))) return { formulas: new Map(), apart: [] };
	const after = new Map(ids.map((id, i) => [id, i]));
	const then = { ...book, sheets: book.sheets.map((one) => (one === sheet ? { ...one, rows: ids.map((id) => one.rows[before.get(id)!]) } : one)) };
	const apart: Place[] = [], columns = at(sheet).columns, rowsOf = new Map<string, Set<string>>();
	for (const cell of filledIn(sheet)) { const [row, column] = cell.split('|'); if (before.has(row)) rowsOf.set(column, (rowsOf.get(column) ?? new Set()).add(row)); }
	/** Where the rows from one place to another end up: null when they lie apart. Sums over the same cells ask only once. */
	const known = new Map<string, [number, number] | null>();
	const spread = (low: number, high: number, left: number, right: number): [number, number] | null => {
		const key = [low, high, left, right].join('|'), found = known.get(key);
		if (found !== undefined) return found;
		const lists = sheet.columns.slice(left, right + 1).flatMap(({ id }) => rowsOf.get(id) ?? []), filled = (id: string) => lists.some((list) => list.has(id)), own = (id: string) => { const place = before.get(id)!; return place >= low && place <= high; };
		let first = Infinity, last = -1;
		for (const { id } of sheet.rows.slice(low, high + 1)) if (filled(id)) { const place = after.get(id)!; first = Math.min(first, place); last = Math.max(last, place); }
		let result: [number, number] | null = [low, high];
		if (last >= 0) {
			const alone = (from: number, to: number) => { for (let place = from; place <= to; place++) if (!own(ids[place]) && filled(ids[place])) return false; return true; };
			if (first >= low && last <= high && alone(low, high)) result = [low, high];
			else if (!alone(first, last)) result = null;
			else {
				// The empty rows it had, as far as they still lie at its ends.
				while (last - first < high - low && last + 1 < ids.length && own(ids[last + 1])) last++;
				while (last - first < high - low && first > 0 && own(ids[first - 1])) first--;
				result = [first, last];
			}
		}
		known.set(key, result);
		return result;
	};
	const formulas = through(book, {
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
				const left = columns.get(from.column), right = columns.get(to.column), found = spread(Math.min(a, b), Math.max(a, b), range.whole ? 0 : Math.min(left ?? 0, right ?? 0), range.whole ? sheet.columns.length - 1 : Math.max(left ?? 0, right ?? 0));
				if (found) [first, last] = a < b ? [ids[found[0]], ids[found[1]]] : [ids[found[1]], ids[found[0]]];
				else apart.push(home);
			}
			return first === from.row && last === to.row ? range : { ...range, from: { ...from, row: first }, to: { ...to, row: last } };
		}
	}, then);
	return { formulas, apart };
}
