/**
 * Formulas follow the cells they count with: when cells are cut and pasted somewhere else or the first or last row
 * of what a sum covers is deleted, as in Excel, and when somebody keeps a sort order for everybody. Otherwise the sum would go on without them and nobody
 * would notice, or show #REF!.
 */
import { cellKey, heads, onlyText, renderFormula, type CellVersion, type Expr, type Ref, type SheetSnapshot, type WorkbookSnapshot } from './formula';
import type { Change } from './model';
import { fromSheet } from './refText';
import { typedNumber } from './values';

type Range = Expr & { type: 'range' };
interface Place { sheet: string; row: string; column: string }
/**
 * `home`: the cell the formula stands in. `together`: ranges whose rows belong to each other, as in
 * SUMIF(A1:A9,"Rent",B1:B9). They all follow the same way or not at all.
 */
interface Follow { ref?: (ref: Ref) => Ref; range: (range: Range, home: Place) => Range; together?: (ranges: Range[], home: Place) => Range[] }
/** The same expression comes back when nothing in it changes. `known`: ranges that were settled together. */
function inside(expr: Expr, follow: Follow, home: Place, known: Map<Expr, Expr>): Expr {
	switch (expr.type) {
		case 'ref': return known.get(expr) ?? follow.ref?.(expr) ?? expr;
		case 'range': return known.get(expr) ?? follow.range(expr, home);
		case 'unary': { const value = inside(expr.value, follow, home, known); return value === expr.value ? expr : { ...expr, value }; }
		case 'binary': { const left = inside(expr.left, follow, home, known), right = inside(expr.right, follow, home, known); return left === expr.left && right === expr.right ? expr : { ...expr, left, right }; }
		case 'call': { const args = expr.args.map((arg) => inside(arg, follow, home, known)); return args.every((arg, i) => arg === expr.args[i]) ? expr : { ...expr, args }; }
		default: return expr;
	}
}
/** Functions that read the first row of one range with the first of the other, the second with the second, and so on. */
const PAIRS = new Set(['SUMIF', 'SUMIFS', 'COUNTIFS', 'AVERAGEIF', 'AVERAGEIFS', 'MAXIFS', 'MINIFS', 'SUMPRODUCT', 'INDEX', 'LOOKUP', 'XLOOKUP', 'FILTER', 'SORTBY', 'IF']);
/** The ranges an expression reads row by row. INDEX(B1:B9,MATCH(…,A1:A9,0)) does so too, by way of the number MATCH gives. */
function rowByRow(expr: Expr, matching = false): Range[] {
	switch (expr.type) {
		case 'range': return [expr];
		case 'unary': return rowByRow(expr.value, matching);
		case 'binary': return [...rowByRow(expr.left, matching), ...rowByRow(expr.right, matching)];
		case 'call': return expr.name === 'IF' || (matching && ['MATCH', 'XMATCH'].includes(expr.name)) ? expr.args.flatMap((arg) => rowByRow(arg, matching)) : [];
		default: return [];
	}
}
/** `from`: SUMIF(A1:A9,"Rent",B1) names only the first cell of what it adds up. This gives the whole of it. */
function pairsIn(expr: Expr, from: (start: Ref, like: Range) => Range, found: Range[][] = []): Range[][] {
	if (expr.type === 'unary') return pairsIn(expr.value, from, found);
	if (expr.type !== 'binary' && expr.type !== 'call') return found;
	const parts = expr.type === 'binary' ? [expr.left, expr.right] : expr.args, ranges = expr.type === 'binary' || PAIRS.has(expr.name) ? parts.flatMap((part) => rowByRow(part, expr.type === 'call' && expr.name === 'INDEX')) : [];
	const [like, , start] = expr.type === 'call' && ['SUMIF', 'AVERAGEIF'].includes(expr.name) ? expr.args : [];
	if (start?.type === 'ref' && like.type === 'range') ranges.push(from(start, like));
	if (ranges.length > 1) found.push(ranges);
	const taken = new Set<Expr>(ranges);
	for (const part of parts) for (const more of pairsIn(part, from)) if (!more.every((range) => taken.has(range))) found.push(more);
	return found;
}
/**
 * A cut cell as it goes into another place: with everything it is, not only its text. A text "007" from a file stays a
 * text, and an imported formula keeps its last result. On another sheet it goes on counting as what it counted as.
 */
export function carried(version: CellVersion, book: WorkbookSnapshot, from: SheetSnapshot, to: SheetSnapshot): Pick<Change, 'input' | 'keep'> {
	// `imported` on a formula makes a sheet one of an Excel file: the number-like texts of a CSV file would stop counting there.
	const { input, expression, literal, cached, parseError } = version, same = from.id === to.id, texts = () => Object.values(to.cells).some((all) => all.some((one) => typeof one.literal === 'string'));
	const imported = version.imported && (same || ((expression || parseError) && (!onlyText(to) || !texts()))) ? { imported: true } : {};
	if (expression) {
		const text = renderFormula(expression, book, to.id);
		return { input: text, keep: { expression, ...(cached === undefined ? {} : { cached }), ...(text.includes('^') ? {} : imported) } };
	}
	// What Wabi can't read goes on showing the last result of its file.
	if (parseError && cached !== undefined) return { input: same ? input : fromSheet(input, from.name), keep: { parseError, cached, ...imported } };
	if (literal === undefined) return { input: same ? input : fromSheet(input, from.name) };
	if (!same && typeof literal === 'string' && typedNumber(literal) !== null && onlyText(from) !== onlyText(to)) return { input: onlyText(from) ? literal : `'${literal}` };
	return { input, keep: { literal, ...imported } };
}
/** The cells whose formula has to change, by sheet. */
export type Followed = Map<string, Change[]>;
/** `apart`: formulas over several cells that no longer lie side by side, so they can't follow and count something else. */
export interface Follows { formulas: Followed; apart: Place[] }
/** `then`: how the workbook stands when the changes go in. It names the cells. */
function through(book: WorkbookSnapshot, follow: Follow, then = book): Followed {
	const found: Followed = new Map(), axes = new Map(book.sheets.map((sheet) => [sheet.id, at(sheet)]));
	const whole = (start: Ref, like: Range): Range => {
		const one = axes.get(like.from.sheet), own = axes.get(start.sheet), sheet = book.sheets.find(({ id }) => id === start.sheet);
		const row = (own?.rows.get(start.row) ?? NaN) + Math.abs((one?.rows.get(like.to.row) ?? NaN) - (one?.rows.get(like.from.row) ?? NaN)), column = (own?.columns.get(start.column) ?? NaN) + Math.abs((one?.columns.get(like.to.column) ?? NaN) - (one?.columns.get(like.from.column) ?? NaN));
		return { type: 'range', from: start, to: { ...start, row: sheet?.rows[row]?.id ?? start.row, column: sheet?.columns[column]?.id ?? start.column } };
	};
	for (const sheet of book.sheets) {
		const rows = new Set(sheet.rows.map(({ id }) => id)), columns = new Set(sheet.columns.map(({ id }) => id)), list: Change[] = [];
		for (const [cell, all] of Object.entries(sheet.cells)) {
			const versions = heads(all), [row, column] = cell.split('|');
			if (versions.length !== 1 || !versions[0].expression || !rows.has(row) || !columns.has(column)) continue;
			const version: CellVersion = versions[0], home = { sheet: sheet.id, row, column }, known = new Map<Expr, Expr>();
			if (follow.together) for (const ranges of pairsIn(version.expression!, whole)) follow.together(ranges, home).forEach((range, i) => { known.set(ranges[i], range); known.set(ranges[i].from, range.from); });
			const expression = inside(version.expression!, follow, home, known);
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

/** Rows and columns by number, last ones included. */
interface Box { r0: number; r1: number; c0: number; c1: number }
const holds = (box: Box, r: number, c: number) => r >= box.r0 && r <= box.r1 && c >= box.c0 && c <= box.c1;
/** How many cells of a block are filled, without looking at each of them: thousands of running totals ask this. */
function counted(sheet: SheetSnapshot, where: ReturnType<typeof at>) {
	const sums: (Int32Array | undefined)[] = [];
	for (const cell of filledIn(sheet)) {
		const [row, column] = cell.split('|'), r = where.rows.get(row), c = where.columns.get(column);
		if (r !== undefined && c !== undefined) (sums[c] ??= new Int32Array(sheet.rows.length + 1))[r + 1] = 1;
	}
	for (const sum of sums) if (sum) for (let r = 1; r < sum.length; r++) sum[r] += sum[r - 1];
	return ({ r0, r1, c0, c1 }: Box) => {
		let count = 0;
		if (r0 <= r1) for (let c = c0; c <= c1; c++) { const sum = sums[c]; if (sum) count += sum[r1 + 1] - sum[r0]; }
		return count;
	};
}

/** `from[i]` has moved to `to[i]`. `before`: the workbook as it stood until then. */
export function followMove(book: WorkbookSnapshot, sheetId: string, from: { row: string; column: string }[], to: Place[], before = book): Follows {
	const sheet = book.sheets.find(({ id }) => id === sheetId), goal = book.sheets.find(({ id }) => id === to[0]?.sheet), apart: Place[] = [];
	if (!sheet || !goal) return { formulas: new Map(), apart };
	// What was put down where it came from has not moved.
	const went = from.map((cell, i) => ({ ...cell, to: to[i] })).filter((cell) => cell.to.sheet !== sheetId || cell.to.row !== cell.row || cell.to.column !== cell.column);
	const moved = new Map(went.map((cell) => [cellKey(cell.row, cell.column), cell.to]));
	const same = goal === sheet, places = at(sheet), there = same ? places : at(goal);
	const old = before.sheets.find(({ id }) => id === sheetId) ?? sheet, filled = counted(old, places), around = same ? filled : counted(before.sheets.find(({ id }) => id === goal.id) ?? goal, there);
	const one = (r: number, c: number): Box => ({ r0: r, r1: r, c0: c, c1: c }), number = (r: number, c: number) => r * 16384 + c;
	const cells = went.flatMap((cell) => {
		const r = places.rows.get(cell.row), c = places.columns.get(cell.column), tr = there.rows.get(cell.to.row), tc = there.columns.get(cell.to.column);
		return r === undefined || c === undefined || tr === undefined || tc === undefined ? [] : [{ r, c, tr, tc, filled: filled(one(r, c)) > 0, over: around(one(tr, tc)) > 0 }];
	});
	const sources = new Set(cells.map(({ r, c }) => number(r, c))), targets = new Set(cells.map(({ tr, tc }) => number(tr, tc)));
	const reach = cells.reduce((box, { r, c }) => ({ r0: Math.min(box.r0, r), r1: Math.max(box.r1, r), c0: Math.min(box.c0, c), c1: Math.max(box.c1, c) }), { r0: Infinity, r1: -1, c0: Infinity, c1: -1 });
	const target = (ref: Ref) => (ref.sheet === sheetId ? moved.get(cellKey(ref.row, ref.column)) : undefined);
	const ref = (cell: Ref): Ref => { const place = target(cell); return place ? { ...cell, ...place } : cell; };
	const boxOf = (range: Range, where = places): Box | null => {
		const a = where.rows.get(range.from.row), b = where.rows.get(range.to.row), c = where.columns.get(range.from.column), d = where.columns.get(range.to.column);
		return a === undefined || b === undefined || c === undefined || d === undefined ? null : { r0: Math.min(a, b), r1: Math.max(a, b), c0: Math.min(c, d), c1: Math.max(c, d) };
	};
	/** Whether the range counts with what it counted with, nothing less and nothing more. */
	const holdsTheSame = (was: Box, is: Box) => {
		const shared = { r0: Math.max(was.r0, is.r0), r1: Math.min(was.r1, is.r1), c0: Math.max(was.c0, is.c0), c1: Math.min(was.c1, is.c1) };
		// `stay`: what it had that neither moved nor was written over. `both`: how much of that it still has. `foreign`: what would come in.
		let stay = filled(was), both = same ? filled(shared) : 0, foreign = around(is);
		for (const { r, c, tr, tc, filled: full, over } of cells) {
			if (full) {
				if (holds(was, r, c)) { stay--; if (!holds(is, tr, tc)) return false; } else if (holds(is, tr, tc)) return false;
				if (same && holds(shared, r, c)) both--;
				if (same && holds(is, r, c) && !targets.has(number(r, c))) foreign--;
			}
			if (over) {
				if (holds(is, tr, tc)) foreign--;
				if (same && !sources.has(number(tr, tc))) { if (holds(was, tr, tc)) stay--; if (holds(shared, tr, tc)) both--; }
			}
		}
		return stay === both && foreign === both;
	};
	/** `all`: everything in it went somewhere else. `apart`: and doesn't lie side by side any more. */
	const follow = (range: Range): { range: Range; all?: true; apart?: true } => {
		const box = !range.whole && range.from.sheet === sheetId && range.to.sheet === sheetId ? boxOf(range) : null;
		if (!box || box.r0 > reach.r1 || box.r1 < reach.r0 || box.c0 > reach.c1 || box.c1 < reach.c0) return { range };
		const first = target(range.from), last = target(range.to);
		if (!first !== !last) {
			// One whole edge moved in its own direction: the range grows or shrinks with it.
			const slide = (corner: Ref, other: Ref, upright: boolean): Ref | null => {
				const line = upright ? sheet.columns : sheet.rows;
				let end: string | undefined;
				for (let i = upright ? box.c0 : box.r0; i <= (upright ? box.c1 : box.r1); i++) {
					const { id } = line[i], place = moved.get(upright ? cellKey(corner.row, id) : cellKey(id, corner.column));
					if (!place || place.sheet !== sheetId || (upright ? place.column : place.row) !== id) return null;
					end = upright ? place.row : place.column;
				}
				const kind = upright ? places.rows : places.columns, own = upright ? 'row' : 'column', here = kind.get(corner[own])!, rest = kind.get(other[own])!, next = kind.get(end!)!;
				// It must not jump over the other edge.
				return here === rest || Math.sign(next - rest) !== Math.sign(here - rest) ? null : { ...corner, [own]: end };
			};
			const edge = last ? slide(range.to, range.from, true) ?? slide(range.to, range.from, false) : slide(range.from, range.to, true) ?? slide(range.from, range.to, false);
			const next = edge && (last ? { ...range, to: edge } : { ...range, from: edge });
			// Excel lets it grow and shrink whatever lies in between. Here nothing falls out of a sum unseen, and nothing foreign gets in.
			if (next && holdsTheSame(box, boxOf(next)!)) return { range: next };
		}
		const around = { r0: Infinity, r1: -1, c0: Infinity, c1: -1 };
		let gone = 0, down: number | null = null, right = 0, even = true;
		for (const { r, c, tr, tc, filled: full } of cells) if (holds(box, r, c)) {
			around.r0 = Math.min(around.r0, tr); around.r1 = Math.max(around.r1, tr); around.c0 = Math.min(around.c0, tc); around.c1 = Math.max(around.c1, tc);
			if (full) gone++;
			if (down === null) { down = tr - r; right = tc - c; } else if (down !== tr - r || right !== tc - c) even = false;
		}
		const all = gone > 0 && gone === filled(box);
		if (down === null || !(all || (first && last))) return { range };
		// Empty cells it had come along, so the next number typed there still counts.
		const shifted = { r0: box.r0 + down, r1: box.r1 + down, c0: box.c0 + right, c1: box.c1 + right }, fits = even && shifted.r0 >= 0 && shifted.c0 >= 0 && shifted.r1 < goal.rows.length && shifted.c1 < goal.columns.length;
		const turned = { rows: places.rows.get(range.from.row)! > places.rows.get(range.to.row)!, columns: places.columns.get(range.from.column)! > places.columns.get(range.to.column)! };
		const corner = (cell: Ref, end: boolean, box: Box): Ref => ({ ...cell, sheet: goal.id, row: goal.rows[end !== turned.rows ? box.r1 : box.r0].id, column: goal.columns[end !== turned.columns ? box.c1 : box.c0].id });
		for (const next of fits ? [shifted, around] : [around]) if (holdsTheSame(box, next)) return { range: { ...range, from: corner(range.from, false, next), to: corner(range.to, true, next) }, ...(all ? { all } : {}) };
		return all ? { range, all, apart: true } : { range };
	};
	/** Where each filled row of a range stands in what it covers now. null: a row was torn apart. */
	const rowsOf = (was: Box, is: Box) => {
		const rows = new Map<number, number>(), went = new Map<number, number>();
		for (const { r, c, tr, filled: full } of cells) if (full && holds(was, r, c)) {
			if ((rows.get(r - was.r0) ?? tr - is.r0) !== tr - is.r0) return null;
			rows.set(r - was.r0, tr - is.r0); went.set(r, (went.get(r) ?? 0) + 1);
		}
		for (let r = was.r0; r <= was.r1; r++) if (filled({ ...was, r0: r, r1: r }) > (went.get(r) ?? 0)) {
			if ((rows.get(r - was.r0) ?? r - is.r0) !== r - is.r0) return null;
			rows.set(r - was.r0, r - is.r0);
		}
		return rows;
	};
	const placesOf = new Map(book.sheets.map((one) => [one.id, one === sheet ? places : one === goal ? there : at(one)])), known = new Map<string, boolean>();
	const lying = (range: Range) => { const where = range.from.sheet === range.to.sheet && placesOf.get(range.from.sheet); return where ? boxOf(range, where) : null; };
	/** Whether the first row still goes with the first one, and the second with the second. */
	const paired = (ranges: Range[], next: Range[]) => {
		const was = ranges.map(lying), is = next.map(lying), key = JSON.stringify([was, is, next.map((range, i) => range === ranges[i])]), found = known.get(key);
		if (found !== undefined) return found;
		const high = (box: Box | null) => (box ? box.r1 - box.r0 : -1), wide = (box: Box | null) => (box ? box.c1 - box.c0 : -1);
		let result = new Set(is.map(high)).size === 1 && is.every((box, i) => wide(box) === wide(was[i]));
		// Different heights from the start, INDEX(B2:B9,MATCH(…,A1:A9,0)-1): only a block that went as it was keeps that.
		if (new Set(was.map(high)).size > 1) result = cells.every(({ r, c, tr, tc }) => tr - r === cells[0].tr - cells[0].r && tc - c === cells[0].tc - cells[0].c) && is.every((box, i) => high(box) === high(was[i]) && wide(box) === wide(was[i]));
		else if (result) {
			const lines = next.map((range, i) => (range === ranges[i] ? 'same' : rowsOf(was[i]!, is[i]!))), order = new Map<number, number>();
			result = lines.every((line) => line && (line === 'same' || [...line].every(([row, place]) => { const other = order.get(row); order.set(row, place); return other === undefined || other === place; })));
			if (result && lines.includes('same')) result = [...order].every(([row, place]) => row === place);
		}
		known.set(key, result);
		return result;
	};
	const formulas = through(book, {
		ref,
		range(range, home) { const found = follow(range); if (found.apart) apart.push(home); return found.range; },
		together(ranges, home) {
			const found = ranges.map(follow), next = found.map(({ range }) => range);
			if (!found.some((one) => one.apart) && (next.every((range, i) => range === ranges[i]) || paired(ranges, next))) return next;
			// Everything went and got mixed up: it would add up something else. One edge that was pulled away alone leaves them where they are.
			if (found.some((one) => one.all)) apart.push(home);
			return ranges;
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
	const spread = (low: number, high: number, over: number[]): [number, number] | null => {
		const key = [low, high, ...over].join('|'), found = known.get(key);
		if (found !== undefined) return found;
		const lists = over.flatMap((column) => rowsOf.get(sheet.columns[column]?.id) ?? []), filled = (id: string) => lists.some((list) => list.has(id)), own = (id: string) => { const place = before.get(id)!; return place >= low && place <= high; };
		let first = Infinity, last = -1;
		for (const { id } of sheet.rows.slice(low, high + 1)) if (filled(id)) { const place = after.get(id)!; first = Math.min(first, place); last = Math.max(last, place); }
		let result: [number, number] | null;
		const empty = last < 0;
		// An empty sum stays empty: it goes where its empty rows go.
		if (empty) for (const { id } of sheet.rows.slice(low, high + 1)) { const place = after.get(id)!; first = Math.min(first, place); last = Math.max(last, place); }
		const alone = (from: number, to: number) => { for (let place = from; place <= to; place++) if (!own(ids[place]) && filled(ids[place])) return false; return true; };
		if ((empty || (first >= low && last <= high)) && alone(low, high)) result = [low, high];
		else if (!alone(first, last)) result = null;
		else {
			// The empty rows it had, as far as they still lie at its ends.
			while (last - first < high - low && last + 1 < ids.length && own(ids[last + 1])) last++;
			while (last - first < high - low && first > 0 && own(ids[first - 1])) first--;
			result = [first, last];
		}
		known.set(key, result);
		return result;
	};
	const here = (range: Range) => range.whole !== 'columns' && range.from.sheet === sheetId && range.to.sheet === sheetId && before.has(range.from.row) && before.has(range.to.row);
	const span = (range: Range): [number, number] => { const a = before.get(range.from.row)!, b = before.get(range.to.row)!; return [Math.min(a, b), Math.max(a, b)]; };
	const columnsOf = (range: Range) => { const left = range.whole ? 0 : columns.get(range.from.column) ?? 0, right = range.whole ? sheet.columns.length - 1 : columns.get(range.to.column) ?? 0, list: number[] = []; for (let c = Math.min(left, right); c <= Math.max(left, right); c++) list.push(c); return list; };
	const onto = (range: Range, first: string, last: string): Range => (first === range.from.row && last === range.to.row ? range : { ...range, from: { ...range.from, row: first }, to: { ...range.to, row: last } });
	/** Over these places from now on, or over the places it has. */
	const over = (range: Range, found: [number, number] | null) => {
		const a = before.get(range.from.row)!, b = before.get(range.to.row)!, [first, last] = found ? (a < b ? found : [found[1], found[0]]) : [a, b];
		return onto(range, ids[first], ids[last]);
	};
	const running = (range: Range, home: Place): 'from' | 'to' | null => {
		const own = (corner: Ref, other: Ref) => home.sheet === sheetId && corner.row === home.row && !corner.absoluteRow && other.absoluteRow;
		return own(range.to, range.from) ? 'to' : own(range.from, range.to) ? 'from' : null;
	};
	const settle = (range: Range, home: Place): Range => {
		if (!here(range)) return range;
		const { from, to } = range, end = running(range, home);
		if (end) return onto(range, end === 'from' ? from.row : ids[before.get(from.row)!], end === 'to' ? to.row : ids[before.get(to.row)!]);
		// Within one row it travels with that row, as a single cell does.
		if (from.row === to.row) return range;
		const found = spread(...span(range), columnsOf(range));
		if (!found) apart.push(home);
		return over(range, found);
	};
	const formulas = through(book, {
		range: settle,
		together(ranges, home) {
			const tall = ranges.filter((range) => here(range) && range.from.row !== range.to.row), spans = tall.map(span);
			if (!tall.length || tall.every((range) => running(range, home))) return ranges.map((range) => settle(range, home));
			if (tall.length === ranges.length && spans.every(([low, high]) => low === spans[0][0] && high === spans[0][1]) && !tall.some((range) => running(range, home))) {
				// A row counts as filled when one of them has something in it, so they all go the same way.
				const found = spread(...spans[0], [...new Set(tall.flatMap(columnsOf))]);
				if (!found) apart.push(home);
				return ranges.map((range) => over(range, found));
			}
			// Rows that belong together without standing beside each other: no order leaves them so, unless it leaves them alone.
			if (!spans.some(([low, high]) => { for (let row = low; row <= high; row++) if (ids[row] !== sheet.rows[row].id) return true; return false; })) return ranges;
			apart.push(home);
			return ranges.map((range) => (tall.includes(range) ? over(range, null) : range));
		}
	}, then);
	return { formulas, apart };
}
