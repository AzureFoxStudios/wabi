/**
 * Formulas follow the cells they count with: when cells are cut and pasted somewhere else or the first or last row of
 * what a sum covers is deleted, as in Excel, and when somebody keeps a sort order for everybody. Otherwise the sum would
 * go on without them and nobody would notice, or show #REF!.
 */
import { cellKey, heads, onlyText, renderFormula, type CellVersion, type Expr, type Ref, type SheetSnapshot, type WorkbookSnapshot } from './formula';
import type { Change } from './model';
import { fromSheet } from './refText';
import { typedNumber } from './values';

type Range = Expr & { type: 'range' };
export interface Place { sheet: string; row: string; column: string }
/** Where a range stands in its formula. `within`: the function that takes it as it is. `others`: what else the formula names. `many`: the ranges it belongs to have more than one filled cell that moved. */
interface Around { home: Place; within?: string; paired?: true; many?: boolean; others: (Ref | Range)[] }
/** `together`: ranges whose rows belong to each other, as in SUMIF(A1:A9,"Rent",B1:B9). */
interface Follow { ref?: (ref: Ref) => Ref; range: (range: Range, around: Around) => Range; together?: (ranges: Range[], around: Around) => Range[]; check?: (was: Expr, is: Expr, home: Place) => void }
/** The same expression comes back when nothing in it changes. `known`: what was settled together. */
function inside(expr: Expr, follow: Follow, around: Around, known: Map<Expr, Expr>): Expr {
	const deeper = (part: Expr, within?: string) => inside(part, follow, { ...around, within }, known);
	switch (expr.type) {
		case 'ref': return known.get(expr) ?? follow.ref?.(expr) ?? expr;
		case 'range': return known.get(expr) ?? follow.range(expr, around);
		case 'unary': { const value = deeper(expr.value); return value === expr.value ? expr : { ...expr, value }; }
		case 'binary': { const left = deeper(expr.left), right = deeper(expr.right); return left === expr.left && right === expr.right ? expr : { ...expr, left, right }; }
		case 'call': { const args = expr.args.map((arg) => deeper(arg, expr.name)); return args.every((arg, i) => arg === expr.args[i]) ? expr : { ...expr, args }; }
		default: return expr;
	}
}
const partsOf = (expr: Expr): Expr[] => (expr.type === 'binary' ? [expr.left, expr.right] : expr.type === 'unary' ? [expr.value] : expr.type === 'call' ? expr.args : []);
/** The cells and ranges it names, in the order they are written. */
export function* named(expr: Expr): Iterable<Ref | Range> {
	if (expr.type === 'ref' || expr.type === 'range') yield expr;
	for (const part of partsOf(expr)) yield* named(part);
}
/** To these it's all the same how many empty cells there are, and in which order the others stand. */
const ANY_ORDER = new Set(['SUM', 'AVERAGE', 'COUNT', 'COUNTA', 'MIN', 'MAX', 'PRODUCT', 'MEDIAN', 'STDEV', 'STDEV.S', 'STDEV.P', 'STDEVP', 'VAR', 'VAR.S', 'VAR.P', 'VARP', 'SUMSQ', 'LARGE', 'SMALL', 'SUBTOTAL']);
/** To these it's all the same where in its column a list begins (`rows`: the other way round). */
const anywhere = (whole: 'columns' | 'rows', name = '') => ANY_ORDER.has(name) || name === 'COUNTIF' || name === (whole === 'columns' ? 'VLOOKUP' : 'HLOOKUP');
/** These read the first row of one range with the first of the other. Rows that are empty altogether add nothing. */
const PAIRED_SUMS = new Set(['SUMIF', 'SUMIFS', 'AVERAGEIF', 'AVERAGEIFS']);
const PAIRS = new Set([...PAIRED_SUMS, 'COUNTIFS', 'MAXIFS', 'MINIFS', 'SUMPRODUCT', 'INDEX', 'LOOKUP', 'XLOOKUP', 'FILTER', 'SORTBY', 'IF']);
/** The ranges an expression reads row by row. */
function rowByRow(expr: Expr): Range[] {
	return expr.type === 'range' ? [expr] : expr.type === 'call' && expr.name !== 'IF' ? [] : partsOf(expr).flatMap(rowByRow);
}
/** INDEX(B1:B9,MATCH(…,A1:A9,0)) reads both by the same rows, by way of the number MATCH gives. */
function matched(expr: Expr | undefined): Range[] {
	return !expr ? [] : expr.type === 'call' && ['MATCH', 'XMATCH'].includes(expr.name) ? expr.args.flatMap(rowByRow) : partsOf(expr).flatMap(matched);
}
function pairsIn(expr: Expr, sized: (start: Ref | Range, like: Range) => Range): { within?: string; from: Expr[]; ranges: Range[] }[] {
	const inner = partsOf(expr).flatMap((part) => pairsIn(part, sized));
	if (expr.type !== 'binary' && !(expr.type === 'call' && PAIRS.has(expr.name))) return inner;
	const from: Expr[] = expr.type === 'call' && expr.name === 'INDEX' ? [...rowByRow(expr.args[0]), ...matched(expr.args[1])] : partsOf(expr).flatMap(rowByRow), ranges = from as Range[];
	if (expr.type === 'call' && ['SUMIF', 'AVERAGEIF'].includes(expr.name)) {
		// Whatever the third one names, SUMIF begins at its first cell and takes as much as the first one has.
		const [like, , sum] = expr.args;
		if (like?.type === 'range' && (sum?.type === 'ref' || sum?.type === 'range')) return [...inner, { within: expr.name, from: [like, sum], ranges: [like, sized(sum, like)] }];
	}
	return ranges.length < 2 ? inner : [...inner.filter((one) => !one.from.every((range) => from.includes(range))), { within: expr.type === 'call' ? expr.name : undefined, from, ranges }];
}
/** The cells whose formula has to change, by sheet. */
export type Followed = Map<string, Change[]>;
/**
 * `apart`: formulas over several cells that would no longer lie as they did, so they can't follow and count something
 * else. `open`: cells with the entries of two people, and at least one of them would have to change. `twice`: formulas
 * that name the cells that move and also the place they go to, and would count them there a second time.
 */
export interface Follows { formulas: Followed; apart: Place[]; open: Place[]; twice: Place[] }
/** `then`: how the workbook stands when the changes go in. It names the cells. */
function through(book: WorkbookSnapshot, follow: Follow, then = book): Pick<Follows, 'formulas' | 'open'> {
	const formulas: Followed = new Map(), open: Place[] = [], axes = new Map(book.sheets.map((sheet) => [sheet.id, { ...at(sheet), sheet }]));
	/** From the first cell of `start`, as large as `like`. */
	const sized = (start: Ref | Range, like: Range): Range => {
		const [a, b] = start.type === 'range' ? [start.from, start.to] : [start, start], one = axes.get(like.from.sheet), own = axes.get(a.sheet), same: Range = start.type === 'range' ? start : { type: 'range', from: start, to: start };
		if (!one || !own || a.sheet !== b.sheet || (start.type === 'range' && start.whole)) return same;
		const reach = (kind: 'rows' | 'columns', key: 'row' | 'column') => {
			const first = Math.min(own[kind].get(a[key]) ?? NaN, own[kind].get(b[key]) ?? NaN), tall = like.whole && like.whole !== kind ? own.sheet[kind].length - 1 - first : Math.abs((one[kind].get(like.to[key]) ?? NaN) - (one[kind].get(like.from[key]) ?? NaN)), last = first + tall;
			return [own.sheet[kind][first]?.id, own.sheet[kind][last]?.id];
		};
		const [r0, r1] = reach('rows', 'row'), [c0, c1] = reach('columns', 'column');
		if (!r0 || !r1 || !c0 || !c1) return same;
		return r0 === a.row && r1 === b.row && c0 === a.column && c1 === b.column ? same : { type: 'range', from: { ...a, row: r0, column: c0 }, to: { ...b, row: r1, column: c1 } };
	};
	for (const sheet of book.sheets) {
		const { rows, columns } = axes.get(sheet.id)!, list: Change[] = [];
		for (const [cell, all] of Object.entries(sheet.cells)) {
			const versions = heads(all), [row, column] = cell.split('|');
			if (!versions.some(({ expression }) => expression) || !rows.has(row) || !columns.has(column)) continue;
			const home = { sheet: sheet.id, row, column };
			for (const version of versions) {
				if (!version.expression) continue;
				const around: Around = { home, others: [...named(version.expression)] }, known = new Map<Expr, Expr>();
				if (follow.together) for (const { within, from, ranges } of pairsIn(version.expression, sized)) follow.together(ranges, { ...around, within, paired: true }).forEach((range, i) => {
					const own = from[i];
					known.set(own, range === ranges[i] ? own : own.type === 'ref' ? range.from : range);
				});
				const expression = inside(version.expression, follow, around, known);
				if (expression === version.expression) continue;
				follow.check?.(version.expression, expression, home);
				if (versions.length > 1) { open.push(home); break; }
				const input = renderFormula(expression, then, sheet.id);
				// `imported` with a power in it would be read from its text once more.
				list.push({ row, column, input, keep: { expression, ...(version.cached === undefined ? {} : { cached: version.cached }), ...(version.imported && !input.includes('^') ? { imported: true } : {}), ...(version.shows ? { shows: version.shows } : {}) } });
			}
		}
		if (list.length) formulas.set(sheet.id, list);
	}
	return { formulas, open };
}
/**
 * A cut cell as it goes into another place: with everything it is, not only its text. A text "007" from a file stays a
 * text, and an imported formula keeps its last result. On another sheet it goes on counting as what it counted as.
 */
export function carried(version: CellVersion, book: WorkbookSnapshot, from: SheetSnapshot, to: SheetSnapshot): Pick<Change, 'input' | 'keep'> {
	// `imported` on a formula makes a sheet one of an Excel file: the number-like texts of a CSV file would stop counting there.
	const { input, expression, literal, cached, parseError, shows } = version, looks = shows ? { shows } : {}, same = from.id === to.id, texts = () => Object.values(to.cells).some((all) => all.some((one) => typeof one.literal === 'string'));
	const imported = version.imported && (same || ((expression || parseError) && (!onlyText(to) || !texts()))) ? { imported: true } : {};
	if (expression) {
		const text = renderFormula(expression, book, to.id);
		return { input: text, keep: { expression, ...(cached === undefined ? {} : { cached }), ...(text.includes('^') ? {} : imported), ...looks } };
	}
	// What Wabi can't read goes on showing the last result of its file.
	if (parseError && cached !== undefined) return { input: same ? input : fromSheet(input, from.name), keep: { parseError, cached, ...imported } };
	if (literal === undefined) return { input: same ? input : fromSheet(input, from.name) };
	if (!same && typeof literal === 'string' && typedNumber(literal) !== null && onlyText(from) !== onlyText(to)) return { input: onlyText(from) ? literal : `'${literal}` };
	return { input, keep: { literal, ...imported, ...looks } };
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
	const sheet = book.sheets.find(({ id }) => id === sheetId), goal = book.sheets.find(({ id }) => id === to[0]?.sheet), apart: Place[] = [], twice: Place[] = [];
	if (!sheet || !goal) return { formulas: new Map(), apart, open: [], twice };
	const moved = new Map(from.map((cell, i) => [cellKey(cell.row, cell.column), to[i]]));
	const same = goal === sheet, places = at(sheet), there = same ? places : at(goal);
	const old = before.sheets.find(({ id }) => id === sheetId) ?? sheet, filled = counted(old, places), around = same ? filled : counted(before.sheets.find(({ id }) => id === goal.id) ?? goal, there);
	const one = (r: number, c: number): Box => ({ r0: r, r1: r, c0: c, c1: c }), number = (r: number, c: number) => r * 16384 + c;
	const cells = from.flatMap((cell, i) => {
		const r = places.rows.get(cell.row), c = places.columns.get(cell.column), tr = there.rows.get(to[i].row), tc = there.columns.get(to[i].column);
		return r === undefined || c === undefined || tr === undefined || tc === undefined ? [] : [{ r, c, tr, tc, filled: filled(one(r, c)) > 0, over: around(one(tr, tc)) > 0 }];
	});
	const sources = new Set(cells.map(({ r, c }) => number(r, c))), targets = new Set(cells.map(({ tr, tc }) => number(tr, tc)));
	const reach = cells.reduce((box, { r, c }) => ({ r0: Math.min(box.r0, r), r1: Math.max(box.r1, r), c0: Math.min(box.c0, c), c1: Math.max(box.c1, c) }), { r0: Infinity, r1: -1, c0: Infinity, c1: -1 });
	const target = (ref: Ref) => (ref.sheet === sheetId ? moved.get(cellKey(ref.row, ref.column)) : undefined);
	const ref = (cell: Ref): Ref => { const place = target(cell); return !place || (place.sheet === cell.sheet && place.row === cell.row && place.column === cell.column) ? cell : { ...cell, ...place }; };
	/** The corners of A:A are those of the day it was written. It covers the column as it is now. */
	const full = (range: Range): Range => (!range.whole || range.from.sheet !== sheetId ? range : range.whole === 'columns'
		? { ...range, from: { ...range.from, row: sheet.rows[0].id }, to: { ...range.to, row: sheet.rows.at(-1)!.id } }
		: { ...range, from: { ...range.from, column: sheet.columns[0].id }, to: { ...range.to, column: sheet.columns.at(-1)!.id } });
	const boxOn = (id: string, where: typeof places, { from, to, whole }: { from: Ref; to: Ref; whole?: 'columns' | 'rows' }): Box | null => {
		const [a, b] = whole === 'columns' ? [0, where.rows.size - 1] : [where.rows.get(from.row), where.rows.get(to.row)], [c, d] = whole === 'rows' ? [0, where.columns.size - 1] : [where.columns.get(from.column), where.columns.get(to.column)];
		return from.sheet !== id || to.sheet !== id || a === undefined || b === undefined || c === undefined || d === undefined ? null : { r0: Math.min(a, b), r1: Math.max(a, b), c0: Math.min(c, d), c1: Math.max(c, d) };
	};
	const boxOf = (range: { from: Ref; to: Ref; whole?: 'columns' | 'rows' }) => boxOn(sheetId, places, range);
	/** Where all of it lands. */
	const landed = cells.reduce((box, { tr, tc }) => ({ r0: Math.min(box.r0, tr), r1: Math.max(box.r1, tr), c0: Math.min(box.c0, tc), c1: Math.max(box.c1, tc) }), { r0: Infinity, r1: -1, c0: Infinity, c1: -1 });
	const meets = (box: Box, other = landed) => box.r0 <= other.r1 && box.r1 >= other.r0 && box.c0 <= other.c1 && box.c1 >= other.c0;
	const shared = (a: Box, b: Box): Box => ({ r0: Math.max(a.r0, b.r0), r1: Math.min(a.r1, b.r1), c0: Math.max(a.c0, b.c0), c1: Math.min(a.c1, b.c1) });
	const size = (box: Box) => Math.max(0, box.r1 - box.r0 + 1) * Math.max(0, box.c1 - box.c0 + 1);
	/** Whether the range counts with what it counted with, nothing less and nothing more. */
	const holdsTheSame = (was: Box, is: Box) => {
		const middle = shared(was, is);
		// `stay`: what it had that neither moved nor was written over. `both`: how much of that it still has. `foreign`: what would come in.
		let stay = filled(was), both = same ? filled(middle) : 0, foreign = around(is);
		for (const { r, c, tr, tc, filled: full, over } of cells) {
			if (full) {
				if (holds(was, r, c)) { stay--; if (!holds(is, tr, tc)) return false; } else if (holds(is, tr, tc)) return false;
				if (same && holds(middle, r, c)) both--;
				if (same && holds(is, r, c) && !targets.has(number(r, c))) foreign--;
			}
			if (over) {
				if (holds(is, tr, tc)) foreign--;
				if (same && !sources.has(number(tr, tc))) { if (holds(was, tr, tc)) stay--; if (holds(middle, tr, tc)) both--; }
			}
		}
		return stay === both && foreign === both;
	};
	/** `slid`: only one edge went along. `went`: all of it. `lost`: it stays, though all or some of its filled cells have gone away. `stuck`: all of it wants to go and has no room there. `along`: how far a list has moved within its whole column. */
	const follow = (given: Range, { within, paired, many, others }: Around): { range: Range; slid?: true; went?: true; lost?: 'all' | 'some'; stuck?: true; along?: number } => {
		const kept = { range: given }, range = full(given), line = range.whole, box = boxOf(range);
		if (!box || box.r0 > reach.r1 || box.r1 < reach.r0 || box.c0 > reach.c1 || box.c1 < reach.c0) return kept;
		const first = target(range.from), last = target(range.to), whole = !!first && !!last;
		// Nothing in it yet, and what it belongs to goes: its rows go with the others.
		const waiting = !!paired && !!many && !!first && !filled(box);
		// On another sheet nothing stays in its place, also where the address is the same.
		if (!whole && !waiting && (same ? holdsTheSame(box, box) : !leaving(box))) return kept;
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
			const [corner, other] = last ? [range.to, range.from] : [range.from, range.to], edge = (line === 'columns' ? null : slide(corner, other, true)) ?? (line === 'rows' ? null : slide(corner, other, false));
			const next = edge && (last ? { ...range, to: edge } : { ...range, from: edge });
			// Excel lets it grow and shrink whatever lies in between. Here nothing falls out of a sum unseen, nothing foreign
			// gets in, and nothing counts twice because the formula also names the place it goes to.
			if (next) {
				const is = boxOf(next)!;
				const again = others.some((other) => { const part = boxOf(other.type === 'range' ? other : { from: other, to: other }); return !!part && meets(part) && cells.some(({ r, c, tr, tc, filled: full }) => full && holds(box, r, c) && holds(part, tr, tc) && !holds(part, r, c)); });
				if (!again && holdsTheSame(box, is)) return { range: next, slid: true };
			}
		}
		const goes = { r0: Infinity, r1: -1, c0: Infinity, c1: -1 };
		let gone = 0, down: number | null = null, right = 0, even = true;
		for (const { r, c, tr, tc, filled: full } of cells) if (holds(box, r, c)) {
			goes.r0 = Math.min(goes.r0, tr); goes.r1 = Math.max(goes.r1, tr); goes.c0 = Math.min(goes.c0, tc); goes.c1 = Math.max(goes.c1, tc);
			if (full) gone++;
			if (down === null) { down = tr - r; right = tc - c; } else if (down !== tr - r || right !== tc - c) even = false;
		}
		// A list went away from its beginning, and what's left of the range is the room below it: the room goes along.
		const list = (!!first || !!line) && (gone > 1 || !!many) && gone === filled(box), stays = { range: given, ...(gone > 0 ? { lost: gone === filled(box) ? 'all' as const : 'some' as const } : {}) };
		if (down === null || !(whole || list)) return stays;
		/** Along a whole column there is no beginning and no end. */
		const wide = (next: Box): Box => (line === 'columns' ? { ...next, r0: 0, r1: goal.rows.length - 1 } : line === 'rows' ? { ...next, c0: 0, c1: goal.columns.length - 1 } : next);
		const along = line === 'columns' ? down : line === 'rows' ? right : 0;
		// In a sorted or filtered view the cells may land in another arrangement. That's all the same only to a plain sum.
		const next = [
			...(even && (!along || paired || anywhere(line!, within)) ? [wide({ r0: box.r0 + down, r1: box.r1 + down, c0: box.c0 + right, c1: box.c1 + right })] : []), ...(!paired && ANY_ORDER.has(within ?? '') ? [wide(goes)] : [])
		].find((next) => next.r0 >= 0 && next.c0 >= 0 && next.r1 < goal.rows.length && next.c1 < goal.columns.length && holdsTheSame(box, next));
		if (next) {
			const turned = { rows: places.rows.get(range.from.row)! > places.rows.get(range.to.row)!, columns: places.columns.get(range.from.column)! > places.columns.get(range.to.column)! };
			const corner = (cell: Ref, end: boolean): Ref => ({ ...cell, sheet: goal.id, row: goal.rows[end !== turned.rows ? next.r1 : next.r0].id, column: goal.columns[end !== turned.columns ? next.c1 : next.c0].id });
			const from = corner(range.from, false), to = corner(range.to, true);
			return { range: goal === sheet && from.row === range.from.row && from.column === range.from.column && to.row === range.to.row && to.column === range.to.column ? given : { ...range, from, to }, went: true, along };
		}
		return (whole || (list && line)) && gone > 0 && gone === filled(box) ? { ...stays, stuck: true } : stays;
	};
	const rowsOf = new Map([[goal.id, there.rows], [sheet.id, places.rows]]), rowsOn = (id: string) => {
		if (!rowsOf.has(id)) rowsOf.set(id, at(book.sheets.find((one) => one.id === id) ?? { ...sheet, rows: [], columns: [] }).rows);
		return rowsOf.get(id)!;
	};
	const high = ({ from, to, whole }: Range) => { if (whole === 'columns') return -1; const rows = rowsOn(from.sheet); return Math.abs((rows.get(to.row) ?? 0) - (rows.get(from.row) ?? 0)); };
	const leaving = (box: Box | null) => (box ? cells.reduce((sum, { r, c, filled: full }) => sum + Number(full && holds(box, r, c)), 0) : 0);
	const { formulas, open } = through(book, {
		ref,
		range(range, around) { const found = follow(range, around); if (found.stuck) apart.push(around.home); return found.range; },
		together(ranges, around) {
			const boxes = ranges.map(boxOf), many = boxes.some((box) => box && meets(box, reach)) && boxes.reduce((sum, box) => sum + leaving(box), 0) > 1, found = ranges.map((range) => follow(range, { ...around, many }));
			// One could go and the other can't, though some of it went too: their rows would no longer go with each other. A row
			// that was taken out of a list leaves both where they are. A whole list that has no room there is not put down.
			if (found.some(({ stuck }) => stuck) || (found.some(({ went }) => went) && found.some(({ lost }) => lost))) { if (!found.some(({ lost }) => lost === 'some')) apart.push(around.home); return ranges; }
			// Down by two rows in one column and not in the other: the rows of whole columns would no longer go with each other.
			if (found.some(({ along }) => along && along !== found[0].along) || (found[0].along && !found.every(({ along }) => along === found[0].along))) { apart.push(around.home); return ranges; }
			// Longer or shorter only together: the first row still has to go with the first one.
			const even = !found.some(({ slid }) => slid) || new Set(ranges.map(high)).size === new Set(found.map(({ range }) => high(range))).size;
			return found.map(({ range, slid }, i) => (slid && !even ? ranges[i] : range));
		},
		check(was, is, home) {
			const before = [...named(was)], after = [...named(is)], area = (part: Ref | Range) => boxOn(goal.id, there, part.type === 'range' ? part : { from: part, to: part });
			const again = before.some((part, i) => {
				const box = after[i] === part ? area(part) : null;
				if (!box || !meets(box)) return false;
				const landing = cells.filter(({ tr, tc }) => holds(box, tr, tc));
				// Room that waits for numbers, or a place that is written over as a whole. More than that is somebody's own sum.
				if (landing.length < size(box) && around(box) > 0) return false;
				return before.some((other, n) => {
					const to = after[n] === other ? null : area(after[n]), from = to && boxOf(other.type === 'range' ? other : { from: other, to: other });
					return !!to && !!from && landing.some(({ r, c, tr, tc, filled: full }) => full && holds(from, r, c) && holds(to, tr, tc) && !(same && holds(box, r, c)));
				});
			});
			if (again) twice.push(home);
		}
	});
	return { formulas, apart, open, twice };
}
/** This row or column is about to go: a range that begins or ends there gets one shorter. */
export function followRemoval(book: WorkbookSnapshot, sheetId: string, kind: 'rows' | 'columns', id: string): Pick<Follows, 'formulas' | 'open'> {
	const sheet = book.sheets.find((one) => one.id === sheetId), own = kind === 'rows' ? 'row' : 'column';
	if (!sheet) return { formulas: new Map(), open: [] };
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
 * nothing else has come between them; rows without anything in them don't matter. Otherwise it keeps its place, as in
 * Excel, and is in `apart`. A running total (B$1:B7 in row 7) covers what then stands above it. A row counts as a
 * whole, whichever of its columns a formula reads, so formulas that belong together go the same way.
 */
export function followOrder(book: WorkbookSnapshot, sheetId: string, ids: string[]): Follows {
	const sheet = book.sheets.find(({ id }) => id === sheetId), before = sheet && at(sheet).rows, apart: Place[] = [];
	// Rows that came or went in between: `reorderRows` says so.
	if (!sheet || !before || ids.length !== before.size || ids.some((id) => !before.has(id))) return { formulas: new Map(), apart, open: [], twice: [] };
	const after = new Map(ids.map((id, i) => [id, i])), count = ids.length, then = { ...book, sheets: book.sheets.map((one) => (one === sheet ? { ...one, rows: ids.map((id) => one.rows[before.get(id)!]) } : one)) };
	const written = new Set([...filledIn(sheet)].map((cell) => cell.slice(0, cell.indexOf('|'))));
	/** How many rows up to a place are written in, now and then, and how many are another row then. */
	const sum = (one: (place: number) => boolean) => { const list = new Int32Array(count + 1); for (let i = 0; i < count; i++) list[i + 1] = list[i] + Number(one(i)); return (from: number, to: number) => list[to + 1] - list[from]; };
	const now = sum((i) => written.has(sheet.rows[i].id)), later = sum((i) => written.has(ids[i])), changed = sum((i) => ids[i] !== sheet.rows[i].id);
	/** The nearest written row above and below a place, then. */
	const above = new Int32Array(count + 1), below = new Int32Array(count + 1);
	for (let i = 0, last = -1; i < count; i++) { above[i] = last; if (written.has(ids[i])) last = i; }
	for (let i = count - 1, next = count; i >= 0; i--) { below[i] = next; if (written.has(ids[i])) next = i; }
	// The first and the last place of the written rows of any stretch: from two halves that overlap.
	const levels = [{ first: Int32Array.from(sheet.rows, ({ id }) => (written.has(id) ? after.get(id)! : count)), last: Int32Array.from(sheet.rows, ({ id }) => (written.has(id) ? after.get(id)! : -1)) }];
	for (let step = 1; step * 2 <= count; step *= 2) {
		const { first, last } = levels.at(-1)!, wide = count - step * 2 + 1;
		levels.push({ first: Int32Array.from({ length: wide }, (_, i) => Math.min(first[i], first[i + step])), last: Int32Array.from({ length: wide }, (_, i) => Math.max(last[i], last[i + step])) });
	}
	/** How many written rows change from one side of a place to the other. */
	const crossing = new Int32Array(count + 2);
	for (const [i, { id }] of sheet.rows.entries()) if (written.has(id)) { const place = after.get(id)!; crossing[Math.min(i, place) + 1]++; crossing[Math.max(i, place) + 1]--; }
	for (let i = 1; i < crossing.length; i++) crossing[i] += crossing[i - 1];
	const crossed = (place: number) => crossing[place];
	const known = new Map<string, { rows: [number, number]; exact: boolean } | null>();
	/** Where the rows from one place to another end up: null when they lie apart. `exact`: as many rows as before. */
	const settle = (low: number, high: number) => {
		const own = now(low, high), tall = high - low + 1;
		if (!changed(low, high) || (!own && !later(low, high))) return { rows: [low, high] as [number, number], exact: true };
		if (!own) {
			// An empty sum stays empty: it goes where its empty rows go.
			let first = count, last = -1;
			for (let i = low; i <= high; i++) { const place = after.get(sheet.rows[i].id)!; first = Math.min(first, place); last = Math.max(last, place); }
			return later(first, last) ? null : { rows: [first, last] as [number, number], exact: last - first + 1 === tall };
		}
		const level = 31 - Math.clz32(tall), { first: firsts, last: lasts } = levels[level], half = high - 2 ** level + 1;
		const first = Math.min(firsts[low], firsts[half]), last = Math.max(lasts[low], lasts[half]);
		if (later(first, last) !== own) return null;
		if (first >= low && last <= high && later(low, high) === own) return { rows: [low, high] as [number, number], exact: true };
		// As many rows as it had, if there is room between its neighbours, with the empty ones on the side where they were.
		let lead = 0; while (!written.has(sheet.rows[low + lead].id)) lead++;
		const from = Math.max(above[first] + 1, last - tall + 1), to = Math.min(first, below[last] - tall);
		if (from > to) return { rows: [first, last] as [number, number], exact: false };
		const start = Math.min(to, Math.max(from, first - lead));
		return { rows: [start, start + tall - 1] as [number, number], exact: true };
	};
	/** A:A stays A:A in every order. */
	const all = (range: Range) => range.whole === 'columns' && range.from.sheet === sheetId;
	const here = (range: Range) => all(range) || range.from.sheet === sheetId && range.to.sheet === sheetId && before.has(range.from.row) && before.has(range.to.row);
	const span = (range: Range): [number, number] => { if (all(range)) return [0, count - 1]; const a = before.get(range.from.row)!, b = before.get(range.to.row)!; return [Math.min(a, b), Math.max(a, b)]; };
	const onto = (range: Range, first: string, last: string): Range => (all(range) || (first === range.from.row && last === range.to.row) ? range : { ...range, from: { ...range.from, row: first }, to: { ...range.to, row: last } });
	/** Over these places from now on. */
	const over = (range: Range, [low, high]: [number, number]) => (all(range) ? range : before.get(range.from.row)! <= before.get(range.to.row)! ? onto(range, ids[low], ids[high]) : onto(range, ids[high], ids[low]));
	const running = (range: Range, home: Place): 'from' | 'to' | null => {
		const own = (corner: Ref, other: Ref) => home.sheet === sheetId && !range.whole && corner.row === home.row && !corner.absoluteRow && other.absoluteRow;
		return own(range.to, range.from) ? 'to' : own(range.from, range.to) ? 'from' : null;
	};
	const range = (range: Range, { home, within }: Around): Range => {
		if (!here(range) || all(range)) return range;
		const { from, to } = range, end = running(range, home);
		if (end) {
			// It begins at a place, not at a row. A heading that goes below that place, or another row that comes in from above, and it adds up something else.
			const fixed = before.get(end === 'to' ? from.row : to.row)!, own = before.get(home.row)!;
			if (crossed(fixed + Number(own < fixed || (own === fixed && end === 'from'))) > 0) apart.push(home);
			return onto(range, end === 'from' ? from.row : ids[before.get(from.row)!], end === 'to' ? to.row : ids[before.get(to.row)!]);
		}
		// Within one row it travels with that row, as a single cell does.
		if (from.row === to.row) return range;
		const [low, high] = span(range), key = `${low}|${high}`;
		if (!known.has(key)) known.set(key, settle(low, high));
		const found = known.get(key);
		if (found && (found.exact || ANY_ORDER.has(within ?? '') || PAIRED_SUMS.has(within ?? ''))) return over(range, found.rows);
		apart.push(home);
		return over(range, [low, high]);
	};
	const { formulas, open } = through(book, {
		range,
		together(ranges, around) {
			const tall = ranges.filter((range) => here(range) && (all(range) || range.from.row !== range.to.row) && !running(range, around.home)), spans = tall.map(span);
			const crooked = tall.length > 0 && (tall.length < ranges.length || spans.some(([low, high]) => low !== spans[0][0] || high !== spans[0][1]));
			if (!crooked) return ranges.map((one) => range(one, around));
			// Rows that belong together without standing beside each other: no order leaves them so, unless it leaves them alone.
			if (!spans.some(([low, high]) => changed(low, high))) return ranges;
			apart.push(around.home);
			return ranges.map((one, i) => (tall.includes(one) ? over(one, span(ranges[i])) : one));
		}
	}, then);
	return { formulas, apart, open, twice: [] };
}
