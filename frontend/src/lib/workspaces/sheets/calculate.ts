/**
 * Works out a whole workbook. formula.ts reads and prints formulas, values.ts says what a value
 * means, and this file walks the cells and holds the functions.
 *
 * A cell that needs another cell works that one out first. Long chains (a running balance over ten
 * thousand rows, typed from the bottom up) would be too deep for the browser that way, so past a
 * certain depth the needed cell goes on a list of its own and the asking cell starts again later.
 *
 * A formula can give more than one value (UNIQUE, or A1:A9*2). They go into the empty cells below and
 * beside it, and #SPILL! says when something is in the way.
 */
import { heads, literal, FormulaError, type CellVersion, type Expr, type Ref, type Scalar, type WorkbookSnapshot } from './formula';
import { ARITY, MAX_TEXT, dateDif, dateToSerial, formatText, hasWildcard, parseIsoDate, parseNumberText, serialToDate, shiftMonths, timeSeconds, weekNumber, weekday, weekdayIndex, wildcardFind } from './formulaFunctions';
import { TINY, roundTo, sameNumber, seen } from './numbers';
import { EXCEL_ERRORS, Fault, Sum, add, compare, condition, fail, finite, floor, holds, lookedFor, number, plain, power, remainder, sameKind, text, truth, typedNumber, type Item, type Wanted } from './values';

export interface Calculation {
	/** What each cell shows. */
	values: Record<string, Scalar>;
	errors: Record<string, string>;
	/** Cells that show a text and count as a number: "1,200". */
	counts?: Record<string, number>;
	/** Cells that hold a value of a formula somewhere else, and where that formula stands. */
	filled?: Record<string, string>;
	/** Cells that show the last result from an Excel file, because Wabi doesn't know their formula, and those that count with one. */
	kept?: Record<string, 'own' | 'counts'>;
}

/** What Wabi can't work out though the program the file comes from could: its last result shows. */
const CANT = new Set(['#UNSUPPORTED!', '#ARGS!', '#PARSE!']);
/** Steps before a workbook gives up with #LIMIT!. About ten times a full sheet of running totals. */
const MOST_WORK = 500_000_000;
/** The most values one formula may give. */
const MOST_VALUES = 1_000_000;
/** And milliseconds: the page waits 30 seconds, and on a slow phone the cells that are done should still arrive. */
const LONGEST = 15_000;
/** Nested steps before a cell is put on the list instead. */
const DEEP = 300;

/** What the first number of SUBTOTAL stands for. */
const SUBTOTALS = ['AVERAGE', 'COUNT', 'COUNTA', 'MAX', 'MIN', 'PRODUCT', 'STDEV', 'STDEVP', 'SUM', 'VAR', 'VARP'];
/** The letters behind CHAR and CODE: those of Windows, as in Excel. */
const WINDOWS = new TextDecoder('windows-1252');

const NEW = 0, BUSY = 1, WAITING = 2, DONE = 3, FAILED = 4, KEPT = 5;
/** The result a formula had in the file it came from. */
function lastResult({ cached }: CellVersion): Item | undefined {
	if (cached === undefined || cached === null) return undefined;
	return typeof cached === 'string' && EXCEL_ERRORS.has(cached) ? new Fault(cached) : cached;
}

interface Page {
	id: string;
	rows: number;
	columns: number;
	rowAt: Map<string, number>;
	columnAt: Map<string, number>;
	/** Per column, per row: the number of the cell plus one, or 0 where nothing was ever typed. */
	cells: (Int32Array | undefined)[];
	found: (Found | undefined)[];
	rowIds: string[];
	columnIds: string[];
	/** The formulas on this sheet that may give more than one value. */
	wide: Wide[];
	/** The same ones by the column they stand in, each from top to bottom, with the most any of them gives. */
	wideIn: { column: number; rows: number; columns: number; list: Wide[] }[];
	/** Values a formula worked out on the way, instead of cells. */
	made?: Item[];
	/** How they look, where that differs: "1,200" sorted by a formula still says so. */
	looks?: (string | undefined)[];
}
interface Wide {
	cell: number;
	rows: number;
	columns: number;
	/** What was read here while this formula wasn't done: it must not write there afterwards. */
	read: Area[];
}
/** Where each typed value of a column stands. Cells that still have to be worked out are in `live`. */
interface Found {
	values: Map<string | number | boolean, number[]>;
	textNumbers: Map<number, number[]>;
	live: number[];
}

/** A rectangle of cells. Nothing in it is read until somebody asks. */
class Area {
	constructor(readonly page: Page, readonly top: number, readonly left: number, readonly rows: number, readonly columns: number) {}
	get size() {
		return this.rows * this.columns;
	}
	part(row: number, column: number, rows = 1, columns = 1) {
		return new Area(this.page, this.top + row, this.left + column, rows, columns);
	}
}
type Value = Scalar | Area;

/**
 * Functions that work on single values. Given several, they answer for each: LEN(A1:A3) is three
 * lengths. The list says for which arguments, and `ALL` for every one.
 */
const ALL: number[] = Array.from({ length: 128 }, (_, i) => i);
export const PAIRS = (first: number) => ALL.filter((i) => i >= first && (i - first) % 2 === 0);
export const EACH: Record<string, number[]> = { COUNTIFS: PAIRS(1), SUMIFS: PAIRS(2), AVERAGEIFS: PAIRS(2), MAXIFS: PAIRS(2), MINIFS: PAIRS(2), IFS: ALL, COUNTIF: [1], SUMIF: [1], AVERAGEIF: [1], VLOOKUP: [0], HLOOKUP: [0], XLOOKUP: [0], MATCH: [0], LOOKUP: [0], LARGE: [1], SMALL: [1], RANK: [0], 'RANK.EQ': [0], IF: [0], IFERROR: [0], IFNA: [0], SWITCH: [0] };
for (const name of `NOT ISNUMBER ISTEXT ISBLANK ISERROR ISERR ISNA ISLOGICAL ISNONTEXT N T ABS SIGN INT MOD POWER SQRT EXP LN LOG LOG10 SIN COS TAN RADIANS DEGREES
	ROUND ROUNDUP ROUNDDOWN TRUNC CEILING FLOOR MROUND EVEN ODD ISEVEN ISODD FACT CONCATENATE LEFT RIGHT MID LEN TRIM UPPER LOWER PROPER SUBSTITUTE REPLACE CLEAN CHAR CODE UNICHAR FIND SEARCH
	TEXT VALUE REPT EXACT DATE YEAR MONTH DAY WEEKDAY WEEKNUM ISOWEEKNUM EDATE EOMONTH DATEDIF DAYS TIME HOUR MINUTE SECOND DATEVALUE TIMEVALUE`.split(/\s+/)) EACH[name] = ALL;
/** With a yes/no for each cell, the other arguments are read cell by cell too. */
const TOGETHER = new Set(['IF', 'IFERROR', 'IFNA', 'SWITCH']);

/** Thrown when a chain gets too deep: this cell first, then the one that asked for it. */
class Later {
	constructor(readonly cell: number) {}
}

/**
 * A CSV file came in with every column as text, so its numbers are texts too. An Excel file knows the difference:
 * it has numbers of its own or formulas, and what is text in there is meant.
 */
const onlyText = (sheet: WorkbookSnapshot['sheets'][number]) =>
	!Object.values(sheet.cells).some((versions) => versions.some(({ imported, literal: kept, input }) => imported && (typeof kept === 'number' || typeof kept === 'boolean' || (kept === undefined && input.startsWith('=')))));
/** `now` only feeds TODAY and NOW and is read once, so one calculation never sees two dates. `random` feeds RAND. */
export function calculate(book: WorkbookSnapshot, now?: Date, random: () => number = Math.random): Calculation {
	const pages = new Map<string, Page>();
	const ids: string[] = [], homes: Page[] = [], rowOf: number[] = [], columnOf: number[] = [];
	const formulas: (Expr | undefined)[] = [], results: Item[] = [], state: number[] = [];
	/** What a cell shows when it counts as a number: "1,200" and "2024-06-05" stay as they were typed. */
	const shown: (string | undefined)[] = [];
	const values: Calculation['values'] = {}, errors: Calculation['errors'] = {}, counts: Record<string, number> = {}, maybeWide: number[] = [], filled: Record<string, string> = {}, kept: NonNullable<Calculation['kept']> = {}, last = new Map<number, Item>();

	for (const sheet of book.sheets) {
		const page: Page = {
			id: sheet.id, rows: sheet.rows.length, columns: sheet.columns.length,
			rowAt: new Map(sheet.rows.map((row, i) => [row.id, i])), columnAt: new Map(sheet.columns.map((column, i) => [column.id, i])),
			cells: [], found: [], rowIds: sheet.rows.map((row) => row.id), columnIds: sheet.columns.map((column) => column.id), wide: [], wideIn: []
		};
		pages.set(sheet.id, page);
		const delimited = onlyText(sheet);
		for (const [key, versions] of Object.entries(sheet.cells)) {
			const split = key.indexOf('|'), row = page.rowAt.get(key.slice(0, split)), column = page.columnAt.get(key.slice(split + 1));
			const id = `${sheet.id}/${key}`;
			if (row === undefined || column === undefined) {
				errors[id] = '#REF!';
				continue;
			}
			const latest = versions.length === 1 ? versions : heads(versions);
			if (!latest.length) continue;
			const cell = ids.length, version = latest[0];
			(page.cells[column] ??= new Int32Array(page.rows))[row] = cell + 1;
			ids.push(id); homes.push(page); rowOf.push(row); columnOf.push(column);
			const saved = lastResult(version);
			let formula: Expr | undefined, result: Item = null, own = false, looks: string | undefined;
			if (latest.length > 1) result = new Fault('#CONFLICT!');
			else if (version.parseError) {
				own = saved !== undefined;
				result = saved ?? new Fault(version.parseError);
			}
			else if (version.expression) formula = version.expression;
			else result = version.literal !== undefined ? version.literal : literal(version.input);
			if (typeof result === 'string' && !own && (version.literal === undefined ? !version.input.startsWith("'") : delimited)) {
				const read = typedNumber(result);
				if (read !== null) [looks, result] = [result, read];
			}
			if (typeof result === 'number' && !Number.isFinite(result)) result = new Fault('#NUM!');
			formulas.push(formula); results.push(result); shown.push(looks);
			state.push(formula ? NEW : result instanceof Fault ? FAILED : own ? KEPT : DONE);
			if (own) kept[id] = 'own';
			if (formula && saved !== undefined) last.set(cell, saved);
			// A file from Excel says itself which of its formulas give several values; the others mean one.
			if (formula && !version.imported) maybeWide.push(cell);
		}
	}

	const started = Date.now();
	let work = 0, nextLook = 0, late = false, depth = 0, current = -1, clock = now, leans = false;
	/** How the cell that `single` read last looks, if that differs from what it counts as. */
	let looks: string | undefined;
	const spend = (steps: number) => {
		work += steps;
		if (work > nextLook) {
			nextLook = work + 1_000_000;
			late ||= Date.now() - started > LONGEST;
		}
		if (late || work > MOST_WORK) fail('#LIMIT!');
	};

	/* ---- Cells ---- */

	/** What stands in a cell. Excel's own errors come back as an item, Wabi's are thrown. */
	function itemOf(cell: number): Item {
		if (state[cell] === NEW) settle(cell);
		if (state[cell] === DONE) return results[cell];
		if (state[cell] === KEPT) {
			leans = true;
			return results[cell];
		}
		if (state[cell] === FAILED) {
			const fault = results[cell] as Fault;
			return EXCEL_ERRORS.has(fault.code) ? fault : fail(fault.code);
		}
		return fail('#CYCLE!');
	}
	function settle(cell: number) {
		if (depth > DEEP) throw new Later(cell);
		const asked = current, level = depth, before = leans;
		state[cell] = BUSY;
		current = cell;
		leans = false;
		try {
			depth++;
			const found = evaluate(formulas[cell]!), result = found instanceof Area && found.size > 1 ? fill(cell, found) : single(found);
			if (typeof result === 'number') finite(result);
			put(cell, result, looks);
		} catch (error) {
			if (error instanceof Later) {
				state[cell] = NEW;
				throw error;
			}
			const code = error instanceof FormulaError ? error.code : '#ERROR!', saved = CANT.has(code) ? last.get(cell) : undefined;
			results[cell] = saved ?? new Fault(code);
			state[cell] = results[cell] instanceof Fault ? FAILED : KEPT;
			if (saved !== undefined) kept[ids[cell]] = 'own';
		} finally {
			leans = before;
			current = asked;
			depth = level;
		}
	}
	function put(cell: number, result: Item, look?: string) {
		// A formula that points at an empty cell shows 0, and there is no such thing as minus zero.
		results[cell] = result === null || result === 0 ? 0 : result;
		shown[cell] = look;
		state[cell] = result instanceof Fault ? FAILED : leans ? KEPT : DONE;
		if (state[cell] === KEPT) kept[ids[cell]] = 'counts';
	}
	/** Writes the values of a formula into the cells below and beside it; the first one is the formula's own. */
	function fill(cell: number, found: Area): Item {
		const page = homes[cell], top = rowOf[cell], left = columnOf[cell], self = page.wideIn.find((one) => one.column === left)?.list.find((one) => one.cell === cell);
		if (!self) return fail('#VALUE!');
		if (top + found.rows > page.rows || left + found.columns > page.columns) fail('#SPILL!');
		if (found.size > MOST_VALUES) fail('#LIMIT!');
		spend(found.size * 2);
		const list: Item[] = [];
		for (let r = 0; r < found.rows; r++) for (let c = 0; c < found.columns; c++) list.push(item(found, r, c));
		for (let i = 1; i < list.length; i++) {
			const there = cellAt(page, top + Math.floor(i / found.columns), left + (i % found.columns));
			if (there >= 0 && (formulas[there] || results[there] !== null)) fail('#SPILL!');
		}
		for (const { top: t, left: l, rows, columns } of self.read) if (t < top + found.rows && top < t + rows && l < left + found.columns && left < l + columns) fail('#CYCLE!');
		for (let i = 1; i < list.length; i++) {
			const row = top + Math.floor(i / found.columns), column = left + (i % found.columns);
			let there = cellAt(page, row, column);
			if (there < 0) {
				there = ids.length;
				(page.cells[column] ??= new Int32Array(page.rows))[row] = there + 1;
				ids.push(`${page.id}/${page.rowIds[row]}|${page.columnIds[column]}`); homes.push(page); rowOf.push(row); columnOf.push(column); formulas.push(undefined); results.push(null); shown.push(undefined); state.push(DONE);
			}
			put(there, list[i], lookOf(found, Math.floor(i / found.columns), i % found.columns));
			filled[ids[there]] = ids[cell];
		}
		for (let c = 0; c < found.columns; c++) page.found[left + c] = undefined;
		looks = lookOf(found, 0, 0);
		return list[0];
	}
	/** Before somebody reads an area: the formulas that may write into it come first. */
	function ready({ page, top, left, rows, columns }: Area) {
		for (const { column, rows: high, columns: broad, list } of page.wideIn) {
			if (column >= left + columns || column + broad <= left) continue;
			let from = 0, to = list.length;
			while (from < to) { const middle = (from + to) >> 1; if (rowOf[list[middle].cell] + high <= top) from = middle + 1; else to = middle; }
			for (; from < list.length && rowOf[list[from].cell] < top + rows; from++) {
				spend(1);
				const one = list[from], row = rowOf[one.cell];
				if (state[one.cell] >= DONE || row + one.rows <= top || column + one.columns <= left) continue;
				if (state[one.cell] === NEW) settle(one.cell);
				else if (rows * columns > 1 || row !== top || column !== left) one.read.push(new Area(page, top, left, rows, columns));
			}
		}
	}
	function settleAll(first: number) {
		const waiting = [first];
		while (waiting.length) {
			const cell = waiting[waiting.length - 1];
			try {
				state[cell] = NEW;
				depth = 0;
				settle(cell);
				waiting.pop();
			} catch (error) {
				if (!(error instanceof Later)) throw error;
				state[cell] = WAITING;
				waiting.push(error.cell);
			}
		}
	}
	const cellAt = (page: Page, row: number, column: number) => (page.cells[column]?.[row] ?? 0) - 1;
	function item(area: Area, row: number, column: number): Item {
		if (area.page.made) return area.page.made[(area.top + row) * area.page.columns + area.left + column];
		if (area.page.wide.length) ready(area.part(row, column));
		const cell = cellAt(area.page, area.top + row, area.left + column);
		return cell < 0 ? null : itemOf(cell);
	}
	const lookOf = ({ page, top, left }: Area, row: number, column: number) =>
		page.made ? page.looks?.[(top + row) * page.columns + left + column] : shown[cellAt(page, top + row, left + column)];
	const value = (found: Item): Scalar => (found instanceof Fault ? fail(found.code) : found);

	/** Reads an area row by row. Empty cells are skipped unless asked for. */
	function walk(area: Area, visit: (found: Item, position: number) => void, empty = false) {
		if (area.page.made) {
			spend(area.size);
			for (let r = 0, at = 0; r < area.rows; r++) for (let c = 0; c < area.columns; c++, at++) {
				const one = item(area, r, c);
				if (empty || one !== null) visit(one, at);
			}
			return;
		}
		ready(area);
		const used: number[] = [];
		for (let c = 0; c < area.columns; c++) if (empty || area.page.cells[area.left + c]) used.push(c);
		spend(used.length * area.rows + 1);
		for (let r = 0; r < area.rows; r++) for (const c of used) {
			const cell = cellAt(area.page, area.top + r, area.left + c);
			if (cell >= 0) visit(state[cell] === DONE ? results[cell] : itemOf(cell), r * area.columns + c);
			else if (empty) visit(null, r * area.columns + c);
		}
	}

	/* ---- Formulas ---- */

	function place(ref: Ref) {
		const page = pages.get(ref.sheet), row = page?.rowAt.get(ref.row), column = page?.columnAt.get(ref.column);
		return page === undefined || row === undefined || column === undefined ? fail('#REF!') : { page, row, column };
	}
	/** A:A and 1:1, as long or as wide as the sheet is now. */
	function strip({ from, to, whole }: Expr & { type: 'range' }): Area {
		const page = pages.get(from.sheet), at = (ref: Ref) => (whole === 'columns' ? page?.columnAt.get(ref.column) : page?.rowAt.get(ref.row));
		const a = at(from), b = at(to);
		if (!page || a === undefined || b === undefined || from.sheet !== to.sheet) return fail('#REF!');
		const first = Math.min(a, b), count = Math.abs(a - b) + 1;
		return whole === 'columns' ? new Area(page, 0, first, page.rows, count) : new Area(page, first, 0, count, page.columns);
	}
	function evaluate(expr: Expr): Value {
		spend(1);
		switch (expr.type) {
			case 'value': {
				const known = expr.value as Item;
				return known instanceof Fault ? fail(known.code) : known;
			}
			case 'ref': {
				const { page, row, column } = place(expr);
				return new Area(page, row, column, 1, 1);
			}
			case 'range': {
				if (expr.whole) return strip(expr);
				const a = place(expr.from), b = place(expr.to);
				if (a.page !== b.page) fail('#REF!');
				return new Area(a.page, Math.min(a.row, b.row), Math.min(a.column, b.column), Math.abs(a.row - b.row) + 1, Math.abs(a.column - b.column) + 1);
			}
		}
		depth++;
		let result: Value;
		if (expr.type === 'unary') {
			const operand = evaluate(expr.value);
			result = expr.op !== '-' ? operand : several(operand) ? each([operand], ([one]) => -number(value(one))) : -number(single(operand));
		} else if (expr.type === 'binary') {
			const left = evaluate(expr.left), right = evaluate(expr.right);
			if (several(left) || several(right)) result = each([left, right], ([a, b], [aLooks, bLooks]) => combine(expr.op, value(a), value(b), aLooks, bLooks));
			else {
				const a = single(left), aLooks = looks, b = single(right);
				result = combine(expr.op, a, b, aLooks, looks);
			}
		}
		else result = call(expr.name, expr.args);
		depth--;
		return result;
	}
	function combine(op: string, a: Scalar, b: Scalar, aLooks?: string, bLooks?: string): Scalar {
		switch (op) {
			case '&': return short((aLooks ?? text(a)) + (bLooks ?? text(b)));
			case '+': return add(number(a), number(b));
			case '-': return add(number(a), -number(b));
			case '*': return finite(number(a) * number(b));
			case '/': {
				const above = number(a), below = number(b);
				return below === 0 ? fail('#DIV/0!') : finite(above / below);
			}
			case '^': return power(number(a), number(b));
			// "1,200" in a cell equals the number 1200 and the text "1,200".
			default: return holds(op, compare(typeof b === 'string' ? (aLooks ?? a) : a, typeof a === 'string' ? (bLooks ?? b) : b));
		}
	}
	const several = (found: Value): found is Area => found instanceof Area && found.size > 1;
	/** A table of values that stands in no sheet. */
	function made(rows: number, columns: number, list: Item[], looks?: (string | undefined)[]) {
		if (list.length > MOST_VALUES) fail('#LIMIT!');
		spend(list.length);
		return new Area({ id: '', rows, columns, rowAt: new Map(), columnAt: new Map(), cells: [], found: [], rowIds: [], columnIds: [], wide: [], wideIn: [], made: list, looks }, 0, 0, rows, columns);
	}
	/** Works something out cell by cell. A single row, column or value goes with every row or column of the others. */
	function each(found: Value[], work: (items: Item[], looks: (string | undefined)[]) => Scalar): Area {
		const areas = found.filter((one): one is Area => one instanceof Area), rows = Math.max(...areas.map((one) => one.rows)), columns = Math.max(...areas.map((one) => one.columns));
		if (rows * columns > MOST_VALUES) fail('#LIMIT!');
		for (const one of areas) ready(one);
		const list: Item[] = [], seenAs: (string | undefined)[] = [];
		for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) {
			const at = (one: Area): [Area, number, number] => [one, one.rows === 1 ? 0 : r, one.columns === 1 ? 0 : c];
			const items = found.map((one): Item => !(one instanceof Area) ? one
				: (r < one.rows || one.rows === 1) && (c < one.columns || one.columns === 1) ? item(...at(one)) : new Fault('#N/A'));
			const theirs = found.map((one) => (one instanceof Area ? lookOf(...at(one)) : undefined));
			looks = undefined;
			const result = attempt(() => work(items, theirs));
			seenAs.push('value' in result ? looks : undefined);
			list.push('value' in result ? result.value : new Fault(result.code));
		}
		spend(list.length * found.length);
		return made(rows, columns, list, seenAs);
	}
	/** A value that is already known, in the place of an argument. */
	const known = (one: Item | Area) => ({ type: 'value', value: one }) as Expr;
	const listOf = (area: Area) => {
		const list: Item[] = [];
		walk(area, (one) => list.push(one), true);
		return list;
	};

	/** The most rows and columns a formula may give. One cell for nearly all, and only that is told without reading any. */
	function reach(expr: Expr | undefined): [number, number] {
		const larger = (parts: (Expr | undefined)[]) => parts.map(reach).reduce(([a, b], [c, d]) => [Math.max(a, c), Math.max(b, d)], [1, 1]);
		const all = (part: Expr | undefined) => !part || (part.type === 'value' && !part.value);
		if (!expr) return [1, 1];
		if (expr.type === 'range') {
			const found = attempt(() => evaluate(expr));
			return 'value' in found && found.value instanceof Area ? [found.value.rows, found.value.columns] : [1, 1];
		}
		if (expr.type === 'unary') return reach(expr.value);
		if (expr.type === 'binary') return larger([expr.left, expr.right]);
		if (expr.type !== 'call') return [1, 1];
		const { name, args } = expr;
		switch (name) {
			case 'UNIQUE': case 'SORT': case 'SORTBY': return reach(args[0]);
			case 'FILTER': return larger([args[0], args[2]]);
			case 'TRANSPOSE': { const [rows, columns] = reach(args[0]); return [columns, rows]; }
			case 'SEQUENCE': case 'OFFSET': {
				const size = (part: Expr | undefined, own: number) => (!part ? own : part.type === 'value' ? (typeof part.value === 'number' ? Math.max(1, part.value) : own) : Infinity);
				const [rows, columns] = name === 'OFFSET' ? reach(args[0]) : [1, 1];
				return name === 'OFFSET' ? [size(args[3], rows), size(args[4], columns)] : [size(args[0], 1), size(args[1], 1)];
			}
			case 'ROW': return [reach(args[0])[0], 1];
			case 'COLUMN': return [1, reach(args[0])[1]];
			case 'INDEX': { const [rows, columns] = reach(args[0]); return !args[2] && rows === 1 ? [1, all(args[1]) ? columns : 1] : [all(args[1]) ? rows : 1, all(args[2]) ? columns : 1]; }
			case 'XLOOKUP': {
				if (reach(args[0]).some((size) => size > 1)) return reach(args[0]);
				const [rows, columns] = reach(args[2]), across = reach(args[1])[1] > 1, other = reach(args[3]);
				return across ? [Math.max(rows, other[0]), other[1]] : [other[0], Math.max(columns, other[1])];
			}
			case 'IF': case 'IFS': case 'IFERROR': case 'IFNA': case 'SWITCH': case 'CHOOSE': return larger(args);
		}
		return Object.hasOwn(EACH, name) ? larger(EACH[name].slice(0, args.length).map((i) => args[i])) : [1, 1];
	}

	/** One value: a single cell stands for what is in it, more than one cell is #VALUE!. */
	function single(found: Value): Scalar {
		looks = undefined;
		if (!(found instanceof Area)) return found;
		if (found.size !== 1) return fail('#VALUE!');
		const one = value(item(found, 0, 0));
		looks = lookOf(found, 0, 0);
		return one;
	}
	const valueOf = (expr: Expr) => single(evaluate(expr));
	const numberOf = (expr: Expr) => number(valueOf(expr));
	const wholeOf = (expr: Expr) => Math.trunc(numberOf(expr));
	/** A part that was left out, as in XLOOKUP(A1,B:B,C:C,,-1), is as good as none. */
	const given = (part: Expr | undefined): part is Expr => !!part && !(part.type === 'value' && part.value === null);
	const textOf = (expr: Expr) => { const found = valueOf(expr); return looks ?? text(found); };
	const short = (result: string) => (result.length > MAX_TEXT ? fail('#VALUE!') : result);
	function areaOf(expr: Expr): Area {
		const found = evaluate(expr);
		return found instanceof Area ? found : fail('#VALUE!');
	}
	/** Runs `job` and catches Excel's own errors only. A cycle or a conflict always shows. */
	function attempt<T>(job: () => T): { value: T } | { code: string } {
		const level = depth;
		try {
			return { value: job() };
		} catch (error) {
			if (!(error instanceof FormulaError) || !EXCEL_ERRORS.has(error.code)) throw error;
			depth = level;
			return { code: error.code };
		}
	}
	/** The value of a branch, with an error in a single cell already thrown, so IFERROR sees it. */
	function branch(expr: Expr): Value {
		const found = evaluate(expr);
		if (found instanceof Area && found.size === 1) single(found);
		return found;
	}

	/* ---- What several functions share ---- */

	/** Numbers in cells count; text and yes/no in cells do not. What is typed into the formula must be a number. */
	function eachNumber(args: Expr[], visit: (x: number) => void) {
		for (const arg of args) {
			const found = evaluate(arg);
			if (found instanceof Area) walk(found, (one) => {
				if (typeof one === 'number') visit(one);
				else if (one instanceof Fault) fail(one.code);
			});
			else visit(number(found));
		}
	}
	function numbers(args: Expr[]) {
		const list: number[] = [];
		eachNumber(args, (x) => list.push(x));
		return list;
	}
	function total(args: Expr[]) {
		const sum = new Sum();
		eachNumber(args, (x) => sum.add(x));
		return sum;
	}
	const average = (sum: Sum) => (sum.count ? sum.value / sum.count : fail('#DIV/0!'));
	/** AND, OR and XOR: text and empty cells are stepped over, and with nothing left there is no answer. */
	function answers(args: Expr[]) {
		const list: boolean[] = [];
		for (const arg of args) {
			const found = evaluate(arg);
			if (found instanceof Area) walk(found, (one) => {
				if (one instanceof Fault) fail(one.code);
				if (typeof one === 'boolean' || typeof one === 'number') list.push(truth(one));
			});
			else list.push(truth(found));
		}
		return list.length ? list : fail('#VALUE!');
	}
	/** All values as text, in reading order. */
	function texts(args: Expr[], skipEmpty: boolean) {
		const list: string[] = [];
		const take = (one: Scalar) => {
			if (!skipEmpty || (one !== null && one !== '')) list.push(text(one));
		};
		for (const arg of args) {
			const found = evaluate(arg);
			if (found instanceof Area) walk(found, (one, position) => {
				take(lookOf(found, Math.floor(position / found.columns), position % found.columns) ?? value(one));
			}, !skipEmpty);
			else take(found);
		}
		return list;
	}

	/** Built once per column and only from typed values, so it never has to work anything out. */
	function foundIn(page: Page, column: number): Found {
		return (page.found[column] ??= (() => {
			const found: Found = { values: new Map(), textNumbers: new Map(), live: [] };
			const note = <K>(map: Map<K, number[]>, key: K, row: number) => {
				const rows = map.get(key);
				if (rows) rows.push(row);
				else map.set(key, [row]);
			};
			page.cells[column]?.forEach((number, row) => {
				if (!number) return;
				const cell = number - 1, one = results[cell];
				if (formulas[cell] || state[cell] === KEPT || one instanceof Fault) found.live.push(row);
				else if (typeof one === 'number') {
					note(found.values, seen(one), row);
					if (shown[cell] !== undefined) note(found.values, plain(shown[cell]!), row);
				}
				else if (typeof one === 'string') {
					note(found.values, plain(one), row);
					const read = parseNumberText(one);
					if (read !== null) note(found.textNumbers, seen(read), row);
				} else if (one !== null) note(found.values, one, row);
			});
			spend(page.rows);
			return found;
		})());
	}
	/** The first place in an ascending list that is not before `row`. */
	function from(rows: number[], row: number) {
		let low = 0, high = rows.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (rows[middle] < row) low = middle + 1;
			else high = middle;
		}
		return low;
	}
	/** The positions in an area that hold what is wanted, in reading order. */
	function matches(area: Area, wanted: Wanted): number[] {
		const list: number[] = [];
		ready(area);
		if (!wanted.exact || area.page.made) {
			spend(area.rows * 4);
			walk(area, (one, position) => { if (wanted.test(one)) list.push(position); }, wanted.test(null));
			return list;
		}
		const { value: target, textNumbers } = wanted.exact;
		const keys = typeof target === 'number' ? new Set([target, target * (1 - TINY), target * (1 + TINY)].map(seen)) : [typeof target === 'string' ? plain(target) : target];
		for (let c = 0; c < area.columns; c++) {
			if (!area.page.cells[area.left + c]) continue;
			const found = foundIn(area.page, area.left + c), end = area.top + area.rows;
			const look = (rows: number[] | undefined) => {
				if (!rows) return;
				for (let i = from(rows, area.top); i < rows.length && rows[i] < end; i++) {
					spend(1);
					const cell = cellAt(area.page, rows[i], area.left + c);
					// Somebody who looks for "1,200" finds the cell that says so.
					if (wanted.test(itemOf(cell)) || (typeof target === 'string' && shown[cell] !== undefined && plain(shown[cell]!) === plain(target))) list.push((rows[i] - area.top) * area.columns + c);
				}
			};
			for (const key of keys) {
				look(found.values.get(key));
				if (textNumbers) look(found.textNumbers.get(key as number));
			}
			look(found.live);
		}
		if (list.some((position, i) => i > 0 && position < list[i - 1])) {
			spend(list.length * 4);
			list.sort((a, b) => a - b);
		}
		return list;
	}
	/** The positions where every pair of range and condition agrees. All ranges must have one shape. */
	function allMatch(pairs: Expr[]) {
		let shape: Area | undefined, positions: number[] = [];
		for (let i = 0; i < pairs.length; i += 2) {
			const area = areaOf(pairs[i]), wanted = condition(valueOf(pairs[i + 1]));
			if (!shape) {
				shape = area;
				positions = matches(area, wanted);
			} else {
				if (area.rows !== shape.rows || area.columns !== shape.columns) fail('#VALUE!');
				spend(positions.length);
				positions = positions.filter((position) => wanted.test(itemAt(area, position)));
			}
		}
		return { positions, shape: shape! };
	}
	const itemAt = (area: Area, position: number) => item(area, Math.floor(position / area.columns), position % area.columns);
	/** The numbers of `area` at these positions; cells past the edge of the sheet hold nothing. */
	function picked(area: Area, positions: number[], columns: number, visit: (x: number) => void) {
		spend(positions.length);
		for (const position of positions) {
			const one = value(item(area, Math.floor(position / columns), position % columns));
			if (typeof one === 'number') visit(one);
		}
	}
	/** SUMIF and AVERAGEIF: the range to add up starts where it is told and is as large as the first. */
	function conditionalSum(args: Expr[]) {
		const area = areaOf(args[0]), wanted = condition(valueOf(args[1])), from = args[2] ? areaOf(args[2]) : area, sum = new Sum();
		picked(from, matches(area, wanted), area.columns, (x) => sum.add(x));
		return sum;
	}
	/** SUMIFS and relatives: the range to add up comes first and has the same shape as the others. */
	function conditionalNumbers(args: Expr[]) {
		if (args.length % 2 === 0) fail('#ARGS!');
		const from = areaOf(args[0]), { positions, shape } = allMatch(args.slice(1)), list: number[] = [];
		if (from.rows !== shape.rows || from.columns !== shape.columns) fail('#VALUE!');
		picked(from, positions, shape.columns, (x) => list.push(x));
		return list;
	}
	function added(list: number[]) {
		const sum = new Sum();
		for (const x of list) sum.add(x);
		return sum;
	}
	const inOrder = new Map<string, number[]>();
	/** The numbers of an area from small to large. A column of RANK asks for the same ones in every row. */
	function ascending(area: Area) {
		const key = [area.page.id, area.top, area.left, area.rows, area.columns].join('|');
		// Worked-out lists have no name to remember them by.
		let list = area.page.made ? undefined : inOrder.get(key);
		if (!list) {
			const all: number[] = [];
			walk(area, (one) => { if (typeof one === 'number') all.push(one); else if (one instanceof Fault) fail(one.code); });
			spend(all.length * 16);
			list = all.sort((a, b) => a - b);
			if (!area.page.made) inOrder.set(key, list);
		}
		return list;
	}
	/** The first place where `is` holds, in a list where it holds from there on. */
	function firstWhere(list: number[], is: (one: number) => boolean) {
		let low = 0, high = list.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (is(list[middle])) high = middle;
			else low = middle + 1;
		}
		return low;
	}
	const extreme = (list: number[], pick: (a: number, b: number) => number) => (list.length ? list.reduce((a, b) => pick(a, b)) : 0);

	/* ---- Looking things up ---- */

	const lookupValue = (expr: Expr) => valueOf(expr) ?? 0;
	const line = (area: Area, code: string) => (area.rows !== 1 && area.columns !== 1 ? fail(code) : area);
	/** In sorted data: the last value that is not past the one wanted. Errors, empty cells and other kinds are stepped over. */
	function lastBefore(area: Area, target: Exclude<Scalar, null>, direction: 1 | -1) {
		let best = -1;
		for (let i = 0; i < area.size; i++) {
			spend(1);
			const one = itemAt(area, i);
			if (!sameKind(one, target)) continue;
			if (compare(one, target) * direction > 0) break;
			best = i;
		}
		return best;
	}
	/** In any order: the exact value, or else the nearest one on the side asked for. */
	function nearest(area: Area, target: Exclude<Scalar, null>, direction: 1 | -1, reverse: boolean) {
		let best = -1, bestValue: Scalar = null;
		for (let k = 0; k < area.size; k++) {
			spend(1);
			const i = reverse ? area.size - 1 - k : k, one = itemAt(area, i);
			if (!sameKind(one, target)) continue;
			const order = compare(one, target) * direction;
			if (order === 0) return i;
			if (order < 0 && (best < 0 || compare(one, bestValue) * direction > 0)) {
				best = i;
				bestValue = one;
			}
		}
		return best;
	}
	function exactly(area: Area, target: Exclude<Scalar, null>, wild: boolean, reverse = false) {
		const list = matches(area, lookedFor(target, wild));
		return list.length ? list[reverse ? list.length - 1 : 0] : -1;
	}
	function tableLookup(args: Expr[], upright: boolean) {
		const target = lookupValue(args[0]), table = areaOf(args[1]), index = wholeOf(args[2]), near = args[3] ? truth(valueOf(args[3])) : true;
		if (index < 1) fail('#VALUE!');
		if (index > (upright ? table.columns : table.rows)) fail('#REF!');
		const keys = upright ? table.part(0, 0, table.rows, 1) : table.part(0, 0, 1, table.columns);
		const at = near ? lastBefore(keys, target, 1) : exactly(keys, target, true);
		if (at < 0) fail('#N/A');
		return upright ? table.part(at, index - 1) : table.part(index - 1, at);
	}

	/* ---- Dates ---- */

	function dateOf(expr: Expr) {
		const found = valueOf(expr), serial = typeof found === 'string' ? (parseIsoDate(found) ?? number(found)) : number(found);
		return serial < 0 || serial >= 2958466 ? fail('#NUM!') : serial;
	}
	const dayOf = (expr: Expr) => serialToDate(dateOf(expr)) ?? fail('#NUM!');
	function today() {
		clock ??= new Date();
		return dateToSerial(clock.getFullYear(), clock.getMonth() + 1, clock.getDate())!;
	}

	const functions: Record<string, (args: Expr[]) => Value> = {
		SUM: (args) => total(args).value,
		AVERAGE: (args) => average(total(args)),
		MIN: (args) => extreme(numbers(args), Math.min),
		MAX: (args) => extreme(numbers(args), Math.max),
		PRODUCT: (args) => { const list = numbers(args); return list.length ? finite(list.reduce((a, b) => a * b, 1)) : 0; },
		COUNT: (args) => {
			let count = 0;
			for (const arg of args) {
				const found = attempt(() => evaluate(arg));
				if ('code' in found) continue;
				if (found.value instanceof Area) walk(found.value, (one) => { if (typeof one === 'number') count++; });
				else if (typeof found.value !== 'string' || parseNumberText(found.value) !== null) count++;
			}
			return count;
		},
		COUNTA: (args) => {
			let count = 0;
			for (const arg of args) {
				const found = attempt(() => evaluate(arg));
				if ('value' in found && found.value instanceof Area) {
					// What a formula gives has no empty cells: UNIQUE of a list with a gap shows a 0 there.
					const made = !!found.value.page.made;
					walk(found.value, (one) => { if (one !== null || made) count++; }, made);
				} else count++;
			}
			return count;
		},
		MEDIAN: (args) => {
			const list = numbers(args).sort((a, b) => a - b), half = list.length >> 1;
			return !list.length ? fail('#NUM!') : list.length % 2 ? list[half] : (list[half - 1] + list[half]) / 2;
		},
		MODE: (args) => {
			const list = numbers(args), counts = new Map<number, number>();
			let best: number | undefined, most = 1;
			for (const x of list) counts.set(seen(x), (counts.get(seen(x)) ?? 0) + 1);
			for (const x of list) if (counts.get(seen(x))! > most) { most = counts.get(seen(x))!; best = x; }
			return best ?? fail('#N/A');
		},
		STDEV: (args) => {
			const list = numbers(args);
			if (list.length < 2) fail('#DIV/0!');
			return Math.sqrt(spread(list, 1));
		},
		STDEVP: (args) => Math.sqrt(spread(numbers(args), 0)),
		VAR: (args) => spread(numbers(args), 1),
		VARP: (args) => spread(numbers(args), 0),
		SUMSQ: (args) => added(numbers(args).map((x) => x * x)).value,
		PERCENTILE: (args) => percentile(numbers([args[0]]), numberOf(args[1])),
		QUARTILE: (args) => percentile(numbers([args[0]]), Math.trunc(numberOf(args[1])) / 4),
		SUMPRODUCT: (args) => {
			const areas = args.map((arg) => { const found = evaluate(arg); return found instanceof Area ? found : made(1, 1, [found]); }), [{ rows, columns }] = areas, sum = new Sum();
			if (areas.some((one) => one.rows !== rows || one.columns !== columns)) fail('#VALUE!');
			const lists = areas.map(listOf);
			for (let i = 0; i < lists[0].length; i++) {
				let product = 1;
				for (const list of lists) {
					const one = value(list[i]);
					product *= typeof one === 'number' ? one : 0;
				}
				sum.add(product);
			}
			return sum.value;
		},
		// A filter is only one person's view, so its rows count here. Other subtotals do not.
		SUBTOTAL: (args) => {
			const which = wholeOf(args[0]), name = SUBTOTALS[(which > 100 ? which - 100 : which) - 1] ?? fail('#VALUE!'), list: Item[] = [];
			for (const arg of args.slice(1)) {
				const area = areaOf(arg);
				// It looks at the cells themselves, to leave other subtotals out. A list that stands nowhere has none.
				if (area.page.made) fail('#VALUE!');
				ready(area);
				spend(area.size);
				for (let r = 0; r < area.rows; r++) for (let c = 0; c < area.columns; c++) {
					const cell = cellAt(area.page, area.top + r, area.left + c);
					if (cell < 0 || (formulas[cell] && calls(formulas[cell]!, 'SUBTOTAL'))) continue;
					const one = itemOf(cell);
					// An emptied cell is as good as one nobody ever typed in.
					if (one !== null) list.push(one);
				}
			}
			return functions[name]([known(made(list.length, 1, list))]);
		},
		COUNTBLANK: (args) => {
			const area = areaOf(args[0]);
			let filled = 0;
			walk(area, (one) => { if (one !== null && one !== '') filled++; });
			return area.size - filled;
		},
		LARGE: (args) => ranked(args, true),
		SMALL: (args) => ranked(args, false),
		RANK: (args) => {
			const x = numberOf(args[0]);
			const list = ascending(areaOf(args[1])), upward = args[2] ? numberOf(args[2]) !== 0 : false;
			const below = firstWhere(list, (one) => one > x || sameNumber(one, x)), notAbove = firstWhere(list, (one) => one > x && !sameNumber(one, x));
			if (below === notAbove) fail('#N/A');
			return 1 + (upward ? below : list.length - notAbove);
		},

		COUNTIF: (args) => matches(areaOf(args[0]), condition(valueOf(args[1]))).length,
		SUMIF: (args) => conditionalSum(args).value,
		AVERAGEIF: (args) => average(conditionalSum(args)),
		COUNTIFS: (args) => (args.length % 2 ? fail('#ARGS!') : allMatch(args).positions.length),
		SUMIFS: (args) => added(conditionalNumbers(args)).value,
		AVERAGEIFS: (args) => average(added(conditionalNumbers(args))),
		MAXIFS: (args) => extreme(conditionalNumbers(args), Math.max),
		MINIFS: (args) => extreme(conditionalNumbers(args), Math.min),

		// Only the branch that is taken gets worked out.
		IF: (args) => (truth(valueOf(args[0])) ? evaluate(args[1]) : args[2] ? evaluate(args[2]) : false),
		IFS: (args) => {
			if (args.length % 2) fail('#ARGS!');
			for (let i = 0; i < args.length; i += 2) if (truth(valueOf(args[i]))) return evaluate(args[i + 1]);
			return fail('#N/A');
		},
		SWITCH: (args) => {
			const key = valueOf(args[0]), otherwise = args.length % 2 === 0 ? args[args.length - 1] : undefined;
			for (let i = 1; i + 1 < args.length; i += 2) if (compare(key, valueOf(args[i])) === 0) return evaluate(args[i + 1]);
			return otherwise ? evaluate(otherwise) : fail('#N/A');
		},
		IFERROR: (args) => { const found = attempt(() => branch(args[0])); return 'value' in found ? found.value : evaluate(args[1]); },
		IFNA: (args) => {
			const found = attempt(() => branch(args[0]));
			return 'value' in found ? found.value : found.code === '#N/A' ? evaluate(args[1]) : fail(found.code);
		},
		AND: (args) => answers(args).every(Boolean),
		OR: (args) => answers(args).some(Boolean),
		XOR: (args) => answers(args).filter(Boolean).length % 2 === 1,
		NOT: (args) => !truth(valueOf(args[0])),
		CHOOSE: (args) => { const which = wholeOf(args[0]); return which < 1 || which >= args.length ? fail('#VALUE!') : evaluate(args[which]); },
		ISERR: (args) => { const found = attempt(() => valueOf(args[0])); return 'code' in found && found.code !== '#N/A'; },
		ISLOGICAL: (args) => is(args[0], (one) => typeof one === 'boolean'),
		ISNONTEXT: (args) => { const found = attempt(() => valueOf(args[0])); return 'code' in found || typeof found.value !== 'string'; },
		NA: () => fail('#N/A'),
		N: (args) => { const found = valueOf(args[0]); return typeof found === 'string' ? 0 : number(found); },
		T: (args) => { const found = valueOf(args[0]); return typeof found === 'string' ? found : ''; },
		ISNUMBER: (args) => is(args[0], (one) => typeof one === 'number'),
		ISTEXT: (args) => is(args[0], (one) => typeof one === 'string'),
		ISBLANK: (args) => is(args[0], (one) => one === null),
		ISERROR: (args) => 'code' in attempt(() => valueOf(args[0])),
		ISNA: (args) => { const found = attempt(() => valueOf(args[0])); return 'code' in found && found.code === '#N/A'; },

		ABS: (args) => Math.abs(numberOf(args[0])),
		SIGN: (args) => Math.sign(numberOf(args[0])),
		INT: (args) => floor(numberOf(args[0])),
		MOD: (args) => remainder(numberOf(args[0]), numberOf(args[1])),
		POWER: (args) => power(numberOf(args[0]), numberOf(args[1])),
		SQRT: (args) => { const x = numberOf(args[0]); return x < 0 ? fail('#NUM!') : Math.sqrt(x); },
		ROUND: (args) => finite(roundTo(numberOf(args[0]), args[1] ? numberOf(args[1]) : 0, 'nearest')),
		ROUNDUP: (args) => finite(roundTo(numberOf(args[0]), numberOf(args[1]), 'up')),
		ROUNDDOWN: (args) => finite(roundTo(numberOf(args[0]), numberOf(args[1]), 'down')),
		TRUNC: (args) => finite(roundTo(numberOf(args[0]), args[1] ? numberOf(args[1]) : 0, 'down')),
		MROUND: (args) => { const x = numberOf(args[0]), step = numberOf(args[1]); return step === 0 || x === 0 ? 0 : x < 0 !== step < 0 ? fail('#NUM!') : seen(roundTo(seen(x / step), 0, 'nearest') * step); },
		EVEN: (args) => { const x = numberOf(args[0]); return Math.sign(x) * 2 * Math.ceil(seen(Math.abs(x)) / 2); },
		ODD: (args) => { const x = numberOf(args[0]); return (x < 0 ? -1 : 1) * (2 * Math.ceil((Math.max(1, seen(Math.abs(x))) - 1) / 2) + 1); },
		ISEVEN: (args) => wholeOf(args[0]) % 2 === 0,
		ISODD: (args) => wholeOf(args[0]) % 2 !== 0,
		FACT: (args) => { const n = wholeOf(args[0]); if (n < 0 || n > 170) fail('#NUM!'); let result = 1; for (let i = 2; i <= n; i++) result *= i; return result; },
		GCD: (args) => divisors(args).reduce(common, 0),
		LCM: (args) => divisors(args).reduce((a, b) => (a && b ? wholeOnly((a / common(a, b)) * b) : 0), 1),
		PI: () => Math.PI,
		RAND: () => random(),
		RANDBETWEEN: (args) => { const low = Math.ceil(numberOf(args[0])), high = Math.floor(numberOf(args[1])); return low > high ? fail('#NUM!') : low + Math.floor(random() * (high - low + 1)); },
		EXP: (args) => finite(Math.exp(numberOf(args[0]))),
		LN: (args) => logarithm(numberOf(args[0]), Math.E),
		LOG: (args) => logarithm(numberOf(args[0]), args[1] ? numberOf(args[1]) : 10),
		LOG10: (args) => logarithm(numberOf(args[0]), 10),
		SIN: (args) => Math.sin(numberOf(args[0])),
		COS: (args) => Math.cos(numberOf(args[0])),
		TAN: (args) => Math.tan(numberOf(args[0])),
		RADIANS: (args) => (numberOf(args[0]) * Math.PI) / 180,
		DEGREES: (args) => (numberOf(args[0]) * 180) / Math.PI,

		// Money over time. What is paid out is negative, as in Excel.
		PMT: (args) => { const [rate, n, now, later, first] = loan(args); return n === 0 ? fail('#NUM!') : finite(rate === 0 ? -(now + later) / n : (-rate * (now * (1 + rate) ** n + later)) / ((1 + rate * first) * ((1 + rate) ** n - 1))); },
		FV: (args) => { const [rate, n, pay, now, first] = loan(args); return finite(rate === 0 ? -(now + pay * n) : -(now * (1 + rate) ** n + (pay * (1 + rate * first) * ((1 + rate) ** n - 1)) / rate)); },
		PV: (args) => { const [rate, n, pay, later, first] = loan(args); return finite(rate === 0 ? -(later + pay * n) : -(later + (pay * (1 + rate * first) * ((1 + rate) ** n - 1)) / rate) / (1 + rate) ** n); },
		NPER: (args) => {
			const [rate, pay, now, later, first] = loan(args);
			if (rate === 0) return pay === 0 ? fail('#NUM!') : -(now + later) / pay;
			const due = (pay * (1 + rate * first)) / rate, ratio = (due - later) / (due + now);
			return ratio > 0 ? finite(Math.log(ratio) / Math.log(1 + rate)) : fail('#NUM!');
		},
		NPV: (args) => { const rate = numberOf(args[0]); return rate === -1 ? fail('#DIV/0!') : added(numbers(args.slice(1)).map((x, i) => x / (1 + rate) ** (i + 1))).value; },

		CEILING: (args) => toStep(args, Math.ceil),
		FLOOR: (args) => toStep(args, Math.floor),

		CONCAT: (args) => short(texts(args, true).join('')),
		TEXTJOIN: (args) => {
			const between = textOf(args[0]), skip = truth(valueOf(args[1])), list = texts(args.slice(2), skip);
			if (list.reduce((size, one) => size + one.length + between.length, -between.length) > MAX_TEXT) fail('#VALUE!');
			return list.join(between);
		},
		CONCATENATE: (args) => short(args.map(textOf).join('')),
		REPLACE: (args) => {
			const found = textOf(args[0]), start = wholeOf(args[1]), n = wholeOf(args[2]);
			return start < 1 || n < 0 ? fail('#VALUE!') : short(found.slice(0, start - 1) + textOf(args[3]) + found.slice(start - 1 + n));
		},
		// eslint-disable-next-line no-control-regex
		CLEAN: (args) => textOf(args[0]).replace(/[\u0000-\u001f]/g, ''),
		CHAR: (args) => { const code = wholeOf(args[0]); return code < 1 || code > 255 ? fail('#VALUE!') : WINDOWS.decode(Uint8Array.of(code)); },
		UNICHAR: (args) => { const code = wholeOf(args[0]); return code < 1 || code > 0x10ffff || (code >= 0xd800 && code < 0xe000) ? fail('#VALUE!') : String.fromCodePoint(code); },
		CODE: (args) => {
			const found = textOf(args[0]);
			if (!found) fail('#VALUE!');
			for (let code = 128; code < 256; code++) if (WINDOWS.decode(Uint8Array.of(code)) === found[0]) return code;
			return found.charCodeAt(0) < 128 ? found.charCodeAt(0) : 63;
		},
		LEFT: (args) => { const found = textOf(args[0]), n = args[1] ? wholeOf(args[1]) : 1; return n < 0 ? fail('#VALUE!') : found.slice(0, n); },
		RIGHT: (args) => { const found = textOf(args[0]), n = args[1] ? wholeOf(args[1]) : 1; return n < 0 ? fail('#VALUE!') : n === 0 ? '' : found.slice(-n); },
		MID: (args) => {
			const found = textOf(args[0]), start = wholeOf(args[1]), n = wholeOf(args[2]);
			return start < 1 || n < 0 ? fail('#VALUE!') : found.slice(start - 1, start - 1 + n);
		},
		LEN: (args) => textOf(args[0]).length,
		TRIM: (args) => textOf(args[0]).replace(/ +/g, ' ').replace(/^ | $/g, ''),
		UPPER: (args) => textOf(args[0]).toUpperCase(),
		LOWER: (args) => textOf(args[0]).toLowerCase(),
		PROPER: (args) => textOf(args[0]).toLowerCase().replace(/(^|[^\p{L}])(\p{L})/gu, (_all, before: string, letter: string) => before + letter.toUpperCase()),
		SUBSTITUTE: (args) => {
			const found = textOf(args[0]), old = textOf(args[1]), fresh = textOf(args[2]);
			if (args[3]) {
				const which = wholeOf(args[3]);
				if (which < 1) fail('#VALUE!');
				if (old === '') return found;
				let at = -1;
				for (let i = 0; i < which; i++) {
					at = found.indexOf(old, at < 0 ? 0 : at + old.length);
					if (at < 0) return found;
				}
				return short(found.slice(0, at) + fresh + found.slice(at + old.length));
			}
			if (old === '') return found;
			const parts = found.split(old);
			if (found.length + (parts.length - 1) * (fresh.length - old.length) > MAX_TEXT) fail('#VALUE!');
			return parts.join(fresh);
		},
		FIND: (args) => locate(args, (wanted, within, start) => within.indexOf(wanted, start)),
		SEARCH: (args) => locate(args, (wanted, within, start) => {
			const small = plain(wanted), all = plain(within);
			if (!hasWildcard(small)) return all.indexOf(small, start);
			if (all.length ** 2 * small.length > 5e7) fail('#LIMIT!');
			return wildcardFind(small, all, start, () => spend(all.length));
		}),
		TEXT: (args) => {
			const found = valueOf(args[0]), format = textOf(args[1]);
			if (typeof found === 'boolean') return text(found);
			const x = typeof found === 'string' ? parseNumberText(found) : (found ?? 0);
			return x === null ? found : short(formatText(finite(x), format) ?? fail('#VALUE!'));
		},
		VALUE: (args) => { const found = valueOf(args[0]); return typeof found === 'boolean' ? fail('#VALUE!') : number(found); },
		REPT: (args) => { const found = textOf(args[0]), n = wholeOf(args[1]); return n < 0 || found.length * n > MAX_TEXT ? fail('#VALUE!') : found.repeat(n); },
		EXACT: (args) => textOf(args[0]) === textOf(args[1]),

		TODAY: today,
		NOW: () => { const day = today(), time = clock!; return day + (time.getHours() * 3600 + time.getMinutes() * 60 + time.getSeconds()) / 86400; },
		DATE: (args) => dateToSerial(wholeOf(args[0]), wholeOf(args[1]), wholeOf(args[2])) ?? fail('#NUM!'),
		TIME: (args) => { const seconds = wholeOf(args[0]) * 3600 + wholeOf(args[1]) * 60 + wholeOf(args[2]); return seconds < 0 ? fail('#NUM!') : (seconds % 86400) / 86400; },
		HOUR: (args) => Math.floor(secondsOf(args[0]) / 3600),
		MINUTE: (args) => Math.floor(secondsOf(args[0]) / 60) % 60,
		SECOND: (args) => secondsOf(args[0]) % 60,
		DATEVALUE: (args) => parseIsoDate(textOf(args[0])) ?? fail('#VALUE!'),
		TIMEVALUE: (args) => { const seconds = timeSeconds(textOf(args[0]).trim()); return seconds === null ? fail('#VALUE!') : (seconds % 86400) / 86400; },
		DAYS: (args) => Math.floor(dateOf(args[0])) - Math.floor(dateOf(args[1])),
		WEEKNUM: (args) => weekNumber(dateOf(args[0]), args[1] ? wholeOf(args[1]) : 1) ?? fail('#NUM!'),
		ISOWEEKNUM: (args) => weekNumber(dateOf(args[0]), 21)!,
		NETWORKDAYS: (args) => {
			const a = Math.floor(dateOf(args[0])), b = Math.floor(dateOf(args[1])), from = Math.min(a, b), to = Math.max(a, b), free = holidays(args[2]);
			spend(to - from);
			let count = 0;
			for (let day = from; day <= to; day++) if (worksOn(day, free)) count++;
			return a > b ? -count || 0 : count;
		},
		WORKDAY: (args) => {
			let day = Math.floor(dateOf(args[0])), left = wholeOf(args[1]);
			const step = Math.sign(left), free = holidays(args[2]);
			while (left !== 0) {
				day += step;
				spend(1);
				if (day < 0 || day >= 2958466) fail('#NUM!');
				if (worksOn(day, free)) left -= step;
			}
			return day;
		},
		YEAR: (args) => dayOf(args[0]).y,
		MONTH: (args) => dayOf(args[0]).m,
		DAY: (args) => dayOf(args[0]).d,
		WEEKDAY: (args) => weekday(dateOf(args[0]), args[1] ? wholeOf(args[1]) : 1) ?? fail('#NUM!'),
		EDATE: (args) => shiftMonths(dateOf(args[0]), wholeOf(args[1]), false) ?? fail('#NUM!'),
		EOMONTH: (args) => shiftMonths(dateOf(args[0]), wholeOf(args[1]), true) ?? fail('#NUM!'),
		DATEDIF: (args) => dateDif(dateOf(args[0]), dateOf(args[1]), textOf(args[2])) ?? fail('#NUM!'),

		// These only ask where a cell is, never what is in it, so =ROW(A1) in A1 is fine.
		ROW: (args) => {
			if (!args[0]) return rowOf[current] + 1;
			const { page, top, rows } = areaOf(args[0]);
			return page.made ? fail('#VALUE!') : rows === 1 ? top + 1 : made(rows, 1, Array.from({ length: rows }, (_, i) => top + i + 1));
		},
		COLUMN: (args) => {
			if (!args[0]) return columnOf[current] + 1;
			const { page, left, columns } = areaOf(args[0]);
			return page.made ? fail('#VALUE!') : columns === 1 ? left + 1 : made(1, columns, Array.from({ length: columns }, (_, i) => left + i + 1));
		},
		ROWS: (args) => (args[0] ? areaOf(args[0]).rows : 1),
		COLUMNS: (args) => (args[0] ? areaOf(args[0]).columns : 1),

		VLOOKUP: (args) => tableLookup(args, true),
		HLOOKUP: (args) => tableLookup(args, false),
		MATCH: (args) => {
			const target = lookupValue(args[0]), area = line(areaOf(args[1]), '#N/A'), kind = args[2] ? Math.sign(numberOf(args[2])) : 1;
			const at = kind === 0 ? exactly(area, target, true) : lastBefore(area, target, kind > 0 ? 1 : -1);
			return at < 0 ? fail('#N/A') : at + 1;
		},
		INDEX: (args) => {
			const area = areaOf(args[0]), first = wholeOf(args[1]);
			let row = first, column = args[2] ? wholeOf(args[2]) : 0;
			if (!args[2] && area.rows === 1) [row, column] = [1, first];
			if (row < 0 || column < 0) fail('#VALUE!');
			if (row > area.rows || column > area.columns) fail('#REF!');
			return area.part(row ? row - 1 : 0, column ? column - 1 : 0, row ? 1 : area.rows, column ? 1 : area.columns);
		},
		XLOOKUP: (args) => {
			const target = lookupValue(args[0]), keys = line(areaOf(args[1]), '#VALUE!'), from = areaOf(args[2]);
			const mode = given(args[4]) ? wholeOf(args[4]) : 0, order = given(args[5]) ? wholeOf(args[5]) : 1, across = keys.rows === 1 && keys.columns > 1;
			if (![0, -1, 1, 2].includes(mode) || (order !== 1 && order !== -1)) fail('#VALUE!');
			if ((across ? from.columns : from.rows) !== keys.size) fail('#VALUE!');
			const at = mode === 0 || mode === 2 ? exactly(keys, target, mode === 2, order === -1) : nearest(keys, target, mode === 1 ? -1 : 1, order === -1);
			if (at < 0) return given(args[3]) ? evaluate(args[3]) : fail('#N/A');
			return across ? from.part(0, at, from.rows, 1) : from.part(at, 0, 1, from.columns);
		},
		LOOKUP: (args) => {
			const target = lookupValue(args[0]), table = areaOf(args[1]), across = table.columns > table.rows;
			const keys = args[2] ? line(table, '#N/A') : across ? table.part(0, 0, 1, table.columns) : table.part(0, 0, table.rows, 1), at = lastBefore(keys, target, 1);
			if (at < 0) fail('#N/A');
			if (!args[2]) return across ? table.part(table.rows - 1, at) : table.part(at, table.columns - 1);
			const from = line(areaOf(args[2]), '#N/A');
			return at >= from.size ? fail('#REF!') : from.rows === 1 ? from.part(0, at) : from.part(at, 0);
		},
		OFFSET: (args) => {
			const { page, top, left, rows, columns } = areaOf(args[0]);
			if (page.made) fail('#VALUE!');
			let row = top + wholeOf(args[1]), column = left + wholeOf(args[2]), high = given(args[3]) ? wholeOf(args[3]) : rows, wide = given(args[4]) ? wholeOf(args[4]) : columns;
			if (high < 0) { row += high + 1; high = -high; }
			if (wide < 0) { column += wide + 1; wide = -wide; }
			return !high || !wide || row < 0 || column < 0 || row + high > page.rows || column + wide > page.columns ? fail('#REF!') : new Area(page, row, column, high, wide);
		},

		TRANSPOSE: (args) => { const area = tableOf(args[0]), turned = <T>(list: T[]) => Array.from({ length: list.length }, (_, i) => list[(i % area.rows) * area.columns + Math.floor(i / area.rows)]); return made(area.columns, area.rows, turned(listOf(area)), turned(looksOf(area))); },
		SEQUENCE: (args) => {
			const [rows, columns] = [0, 1].map((i) => (given(args[i]) ? wholeOf(args[i]) : 1)), [start, step] = [2, 3].map((i) => (given(args[i]) ? numberOf(args[i]) : 1));
			if (rows < 1 || columns < 1) fail('#VALUE!');
			if (rows * columns > MOST_VALUES) fail('#LIMIT!');
			return made(rows, columns, Array.from({ length: rows * columns }, (_, i) => seen(finite(start + i * step))));
		},
		UNIQUE: (args) => lines(args[0], args[1], (all) => {
			const once = args[2] ? truth(valueOf(args[2])) : false, counts = new Map<string, number>(), keys = all.map((one) => JSON.stringify(one.map((part) => (part instanceof Fault ? [part.code] : typeof part === 'string' ? plain(part) : typeof part === 'number' ? seen(part) : part))));
			for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
			return all.filter((_, i) => (once ? counts.get(keys[i]) === 1 : counts.delete(keys[i])));
		}),
		SORT: (args) => lines(args[0], args[3], (all) => {
			const by = args[1] ? wholeOf(args[1]) || 1 : 1, order = args[2] ? wholeOf(args[2]) || 1 : 1;
			if (by < 1 || by > all[0].length || Math.abs(order) !== 1) fail('#VALUE!');
			return sorted(all, [{ keys: all.map((one) => one[by - 1]), order }]);
		}),
		SORTBY: (args) => {
			const table = tableOf(args[0]), by: { keys: Item[]; order: number; across: boolean }[] = [];
			for (let i = 1; i < args.length; i += 2) {
				const area = line(tableOf(args[i]), '#VALUE!'), order = args[i + 1] ? wholeOf(args[i + 1]) || 1 : 1, across = area.rows === 1 && area.columns === table.columns && table.size > 1;
				if (area.size !== (across ? table.columns : table.rows) || Math.abs(order) !== 1) fail('#VALUE!');
				by.push({ keys: listOf(area), order, across });
			}
			if (by.some((one) => one.across !== by[0].across)) fail('#VALUE!');
			return lines(args[0], known(by[0].across), (all) => sorted(all, by));
		},
		FILTER: (args) => {
			const table = tableOf(args[0]), wanted = line(tableOf(args[1]), '#VALUE!'), across = wanted.rows === 1 && wanted.columns === table.columns && table.size > 1;
			if (wanted.size !== (across ? table.columns : table.rows)) fail('#VALUE!');
			const keep = listOf(wanted).map((one) => truth(value(one)));
			if (!keep.includes(true)) return args[2] ? evaluate(args[2]) : fail('#CALC!');
			return lines(args[0], known(across), (all) => all.filter((_, i) => keep[i]));
		}
	};
	for (const [name, old] of [['STDEV.S', 'STDEV'], ['STDEV.P', 'STDEVP'], ['VAR.S', 'VAR'], ['VAR.P', 'VARP'], ['RANK.EQ', 'RANK'], ['MODE.SNGL', 'MODE'], ['PERCENTILE.INC', 'PERCENTILE'], ['QUARTILE.INC', 'QUARTILE']]) functions[name] = functions[old];

	/** A range or a table; a single value is a table of one. */
	function tableOf(expr: Expr) {
		const found = evaluate(expr);
		return found instanceof Area ? found : made(1, 1, [found]);
	}
	const looksOf = (area: Area) => Array.from({ length: area.size }, (_, i) => lookOf(area, Math.floor(i / area.columns), i % area.columns));
	/** Changes a table row by row, or column by column where somebody asks for that. */
	function lines(expr: Expr, across: Expr | undefined, change: (all: Item[][]) => Item[][]) {
		const area = tableOf(expr), list = listOf(area), upright = !(across && truth(valueOf(across)));
		const cut = <T>(list: T[]) => Array.from({ length: upright ? area.rows : area.columns }, (_, i) => Array.from({ length: upright ? area.columns : area.rows }, (_, k) => list[upright ? i * area.columns + k : k * area.columns + i]));
		const all = cut(list), looks = cut(looksOf(area)), at = new Map(all.map((one, i) => [one, i])), kept = change(all);
		if (!kept.length) return fail('#CALC!');
		const flat = <T>(parts: T[][]) => (upright ? parts.flat() : Array.from({ length: area.rows * parts.length }, (_, i) => parts[i % parts.length][Math.floor(i / parts.length)]));
		return made(upright ? kept.length : area.rows, upright ? area.columns : kept.length, flat(kept), flat(kept.map((one) => looks[at.get(one)!])));
	}
	/** Numbers, text, yes/no, errors; empty cells stay last both ways, and equal ones keep their order. */
	function sorted(all: Item[][], by: { keys: Item[]; order: number }[]) {
		const kind = (one: Item) => (one instanceof Fault ? 1 : 0);
		spend(all.length * 20 * by.length);
		return all.map((_, i) => i).sort((a, b) => {
			for (const { keys, order } of by) {
				const x = keys[a], y = keys[b];
				if (x === null || y === null) { if (x !== y) return x === null ? 1 : -1; continue; }
				const difference = kind(x) - kind(y) || (x instanceof Fault || y instanceof Fault ? 0 : compare(x, y));
				if (difference) return difference * order;
			}
			return a - b;
		}).map((i) => all[i]);
	}
	/** How far numbers lie from their average, squared; `less` is 1 for a sample. */
	function spread(list: number[], less: 0 | 1) {
		if (list.length <= less) return fail('#DIV/0!');
		const mean = added(list).value / list.length;
		return finite(added(list.map((x) => (x - mean) ** 2)).value / (list.length - less));
	}
	function percentile(list: number[], part: number) {
		if (!list.length || part < 0 || part > 1) return fail('#NUM!');
		list.sort((a, b) => a - b);
		const at = seen(part * (list.length - 1)), low = Math.floor(at), rest = at - low;
		return rest ? add(list[low], rest * (list[low + 1] - list[low])) : list[low];
	}
	const common = (a: number, b: number): number => { while (b) [a, b] = [b, a % b]; return a; };
	const wholeOnly = (x: number) => (Number.isSafeInteger(x) ? x : fail('#NUM!'));
	const divisors = (args: Expr[]) => numbers(args).map((x) => (x < 0 ? fail('#NUM!') : wholeOnly(Math.trunc(x))));
	function logarithm(x: number, base: number) {
		if (x <= 0 || base <= 0) fail('#NUM!');
		if (base === 1) fail('#DIV/0!');
		return base === 10 ? Math.log10(x) : base === 2 ? Math.log2(x) : base === Math.E ? Math.log(x) : seen(Math.log(x) / Math.log(base));
	}
	/** Interest, then three numbers, then whether payments come at the start of each month (1) or at its end (0). */
	const loan = (args: Expr[]) => [...[0, 1, 2, 3].map((i) => (args[i] ? numberOf(args[i]) : 0)), args[4] && numberOf(args[4]) !== 0 ? 1 : 0];
	function secondsOf(expr: Expr) {
		const serial = dateOf(expr);
		return Math.round((serial - Math.floor(serial)) * 86400) % 86400;
	}
	const holidays = (arg: Expr | undefined) => new Set(arg ? numbers([arg]).map(Math.floor) : []);
	const worksOn = (day: number, free: Set<number>) => weekdayIndex(day) % 6 !== 0 && !free.has(day);
	function calls(expr: Expr, name: string): boolean {
		return expr.type === 'call' ? expr.name === name || expr.args.some((arg) => calls(arg, name)) : expr.type === 'unary' ? calls(expr.value, name) : expr.type === 'binary' && (calls(expr.left, name) || calls(expr.right, name));
	}
	function ranked(args: Expr[], fromTop: boolean) {
		const found = evaluate(args[0]), list = found instanceof Area ? ascending(found) : numbers([args[0]]).sort((a, b) => a - b), k = Math.ceil(numberOf(args[1]));
		return k >= 1 && k <= list.length ? list[fromTop ? list.length - k : k - 1] : fail('#NUM!');
	}
	function is(arg: Expr, test: (one: Scalar) => boolean) {
		const found = attempt(() => valueOf(arg));
		return 'value' in found && test(found.value);
	}
	function toStep(args: Expr[], round: (x: number) => number) {
		const x = numberOf(args[0]), step = numberOf(args[1]);
		if (step === 0) return round === Math.floor && x !== 0 ? fail('#DIV/0!') : 0;
		if (x > 0 && step < 0) fail('#NUM!');
		return seen(finite(round(seen(x / step)) * step));
	}
	function locate(args: Expr[], find: (wanted: string, within: string, start: number) => number) {
		const wanted = textOf(args[0]), within = textOf(args[1]), start = args[2] ? wholeOf(args[2]) : 1;
		if (start < 1 || start > within.length + 1) fail('#VALUE!');
		const at = find(wanted, within, start - 1);
		return at < 0 ? fail('#VALUE!') : at + 1;
	}
	function call(name: string, args: Expr[]): Value {
		// A shared sheet can hold functions of a newer app; the server only checks the shape of a name.
		if (!Object.hasOwn(functions, name)) return fail('#UNSUPPORTED!');
		const [least, most] = ARITY[name];
		if (args.length < least || args.length > most) fail('#ARGS!');
		const places = Object.hasOwn(EACH, name) ? EACH[name] : [];
		if (places.some((i) => i < args.length && reach(args[i]).some((size) => size > 1))) {
			const one = (arg: Expr) => { const found = attempt(() => evaluate(arg)); return 'value' in found ? found.value : made(1, 1, [new Fault(found.code)]); };
			const own = args.map((_, i) => i).filter((i) => TOGETHER.has(name) || places.includes(i)), found = own.map((i) => one(args[i]));
			if (found.some(several)) return each(found, (items, theirs) => single(functions[name](args.map((arg, i) => { const at = own.indexOf(i); return at < 0 ? arg : known(theirs[at] === undefined ? items[at] : made(1, 1, [items[at]], [theirs[at]])); }))));
		}
		return functions[name](args);
	}

	for (const cell of maybeWide) {
		const size = attempt(() => reach(formulas[cell]));
		if ('value' in size && size.value.some((one) => one > 1)) homes[cell].wide.push({ cell, rows: size.value[0], columns: size.value[1], read: [] });
	}
	for (const page of pages.values()) {
		page.wide.sort((a, b) => rowOf[a.cell] - rowOf[b.cell] || columnOf[a.cell] - columnOf[b.cell]);
		const places = new Map<number, Wide[]>();
		for (const one of page.wide) { const list = places.get(columnOf[one.cell]); if (list) list.push(one); else places.set(columnOf[one.cell], [one]); }
		for (const [column, list] of places) page.wideIn.push({ column, rows: list.reduce((most, one) => Math.max(most, one.rows), 1), columns: list.reduce((most, one) => Math.max(most, one.columns), 1), list });
	}
	// These first: whoever reads an empty cell has to know what will stand there. Where two want the same cell, the
	// upper one gets it, then the one further left, and not the one that happens to be stored first on this device.
	for (const page of pages.values()) for (const { cell } of page.wide) if (state[cell] === NEW) settleAll(cell);
	for (let cell = 0; cell < ids.length; cell++) {
		if (state[cell] === NEW) settleAll(cell);
		const result = results[cell];
		if (result instanceof Fault) errors[ids[cell]] = result.code;
		else if (shown[cell] !== undefined) {
			values[ids[cell]] = shown[cell]!;
			counts[ids[cell]] = result as number;
		} else values[ids[cell]] = result;
	}
	return { values, errors, ...(Object.keys(counts).length ? { counts } : {}), ...(Object.keys(filled).length ? { filled } : {}), ...(Object.keys(kept).length ? { kept } : {}) };
}
