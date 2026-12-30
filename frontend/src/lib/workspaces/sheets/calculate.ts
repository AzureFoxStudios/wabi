/**
 * Works out a whole workbook. formula.ts reads and prints formulas, values.ts says what a value
 * means, and this file walks the cells and holds the functions.
 *
 * A cell that needs another cell works that one out first. Long chains (a running balance over ten
 * thousand rows, typed from the bottom up) would be too deep for the browser that way, so past a
 * certain depth the needed cell goes on a list of its own and the asking cell starts again later.
 */
import { heads, literal, FormulaError, type Expr, type Ref, type Scalar, type WorkbookSnapshot } from './formula';
import { ARITY, MAX_TEXT, dateDif, dateToSerial, formatText, hasWildcard, parseIsoDate, parseNumberText, serialToDate, shiftMonths, weekday, wildcardFind } from './formulaFunctions';
import { TINY, roundTo, sameNumber, seen } from './numbers';
import { EXCEL_ERRORS, Fault, Sum, add, compare, condition, fail, finite, floor, holds, lookedFor, number, plain, power, remainder, sameKind, text, truth, typedNumber, type Item, type Wanted } from './values';

export interface Calculation {
	/** What each cell shows. */
	values: Record<string, Scalar>;
	errors: Record<string, string>;
	/** Cells that show a text and count as a number: "1,200". */
	counts?: Record<string, number>;
}

/** Steps before a workbook gives up with #LIMIT!. About ten times a full sheet of running totals. */
const MOST_WORK = 500_000_000;
/** And milliseconds: the page waits 30 seconds, and on a slow phone the cells that are done should still arrive. */
const LONGEST = 15_000;
/** Nested steps before a cell is put on the list instead. */
const DEEP = 300;

const NEW = 0, BUSY = 1, WAITING = 2, DONE = 3, FAILED = 4;

interface Page {
	id: string;
	rows: number;
	columns: number;
	rowAt: Map<string, number>;
	columnAt: Map<string, number>;
	/** Per column, per row: the number of the cell plus one, or 0 where nothing was ever typed. */
	cells: (Int32Array | undefined)[];
	found: (Found | undefined)[];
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
/** `now` only feeds TODAY and NOW and is read once, so one calculation never sees two dates. */
export function calculate(book: WorkbookSnapshot, now?: Date): Calculation {
	const pages = new Map<string, Page>();
	const ids: string[] = [], homes: Page[] = [], rowOf: number[] = [], columnOf: number[] = [];
	const formulas: (Expr | undefined)[] = [], results: Item[] = [], state: number[] = [];
	/** What a cell shows when it counts as a number: "1,200" and "2024-06-05" stay as they were typed. */
	const shown: (string | undefined)[] = [];
	const values: Calculation['values'] = {}, errors: Calculation['errors'] = {}, counts: Record<string, number> = {};

	for (const sheet of book.sheets) {
		const page: Page = {
			id: sheet.id, rows: sheet.rows.length, columns: sheet.columns.length,
			rowAt: new Map(sheet.rows.map((row, i) => [row.id, i])), columnAt: new Map(sheet.columns.map((column, i) => [column.id, i])),
			cells: [], found: []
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
			let formula: Expr | undefined, result: Item = null, looks: string | undefined;
			if (latest.length > 1) result = new Fault('#CONFLICT!');
			else if (version.parseError) result = new Fault(version.parseError);
			else if (version.expression) formula = version.expression;
			else result = version.literal !== undefined ? version.literal : literal(version.input);
			if (typeof result === 'string' && (version.literal === undefined ? !version.input.startsWith("'") : delimited)) {
				const read = typedNumber(result);
				if (read !== null) [looks, result] = [result, read];
			}
			if (typeof result === 'number' && !Number.isFinite(result)) result = new Fault('#NUM!');
			formulas.push(formula); results.push(result); shown.push(looks);
			state.push(formula ? NEW : result instanceof Fault ? FAILED : DONE);
		}
	}

	const started = Date.now();
	let work = 0, nextLook = 0, late = false, depth = 0, current = -1, clock = now;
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
		if (state[cell] === FAILED) {
			const fault = results[cell] as Fault;
			return EXCEL_ERRORS.has(fault.code) ? fault : fail(fault.code);
		}
		return fail('#CYCLE!');
	}
	function settle(cell: number) {
		if (depth > DEEP) throw new Later(cell);
		const asked = current, level = depth;
		state[cell] = BUSY;
		current = cell;
		try {
			depth++;
			const result = single(evaluate(formulas[cell]!));
			if (typeof result === 'number') finite(result);
			// A formula that points at an empty cell shows 0, and there is no such thing as minus zero.
			results[cell] = result === null || result === 0 ? 0 : result;
			shown[cell] = looks;
			state[cell] = DONE;
		} catch (error) {
			if (error instanceof Later) {
				state[cell] = NEW;
				throw error;
			}
			results[cell] = new Fault(error instanceof FormulaError ? error.code : '#ERROR!');
			state[cell] = FAILED;
		} finally {
			current = asked;
			depth = level;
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
		const cell = cellAt(area.page, area.top + row, area.left + column);
		return cell < 0 ? null : itemOf(cell);
	}
	const value = (found: Item): Scalar => (found instanceof Fault ? fail(found.code) : found);

	/** Reads an area row by row. Empty cells are skipped unless asked for. */
	function walk(area: Area, visit: (found: Item, position: number) => void, empty = false) {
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
			case 'value': return expr.value;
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
			const operand = valueOf(expr.value);
			result = expr.op === '-' ? -number(operand) : operand;
		} else if (expr.type === 'binary') {
			const left = valueOf(expr.left), leftLooks = looks, right = valueOf(expr.right);
			result = combine(expr.op, left, right, leftLooks, looks);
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
	/** One value: a single cell stands for what is in it, more than one cell is #VALUE!. */
	function single(found: Value): Scalar {
		looks = undefined;
		if (!(found instanceof Area)) return found;
		if (found.size !== 1) return fail('#VALUE!');
		const cell = cellAt(found.page, found.top, found.left), one = cell < 0 ? null : value(itemOf(cell));
		looks = shown[cell];
		return one;
	}
	const valueOf = (expr: Expr) => single(evaluate(expr));
	const numberOf = (expr: Expr) => number(valueOf(expr));
	const wholeOf = (expr: Expr) => Math.trunc(numberOf(expr));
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
				const cell = cellAt(found.page, found.top + Math.floor(position / found.columns), found.left + position % found.columns);
				take(shown[cell] ?? value(one));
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
				if (formulas[cell] || one instanceof Fault) found.live.push(row);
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
		if (!wanted.exact) {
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
		let list = inOrder.get(key);
		if (!list) {
			const all: number[] = [];
			walk(area, (one) => { if (typeof one === 'number') all.push(one); else if (one instanceof Fault) fail(one.code); });
			spend(all.length * 16);
			inOrder.set(key, list = all.sort((a, b) => a - b));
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
				if ('value' in found && found.value instanceof Area) walk(found.value, (one) => { if (one !== null) count++; });
				else count++;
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
			const mean = added(list).value / list.length;
			return Math.sqrt(finite(added(list.map((x) => (x - mean) ** 2)).value / (list.length - 1)));
		},
		LARGE: (args) => ranked(args, (a, b) => b - a),
		SMALL: (args) => ranked(args, (a, b) => a - b),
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
		CEILING: (args) => toStep(args, Math.ceil),
		FLOOR: (args) => toStep(args, Math.floor),

		CONCAT: (args) => short(texts(args, true).join('')),
		TEXTJOIN: (args) => {
			const between = textOf(args[0]), skip = truth(valueOf(args[1])), list = texts(args.slice(2), skip);
			if (list.reduce((size, one) => size + one.length + between.length, -between.length) > MAX_TEXT) fail('#VALUE!');
			return list.join(between);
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
		YEAR: (args) => dayOf(args[0]).y,
		MONTH: (args) => dayOf(args[0]).m,
		DAY: (args) => dayOf(args[0]).d,
		WEEKDAY: (args) => weekday(dateOf(args[0]), args[1] ? wholeOf(args[1]) : 1) ?? fail('#NUM!'),
		EDATE: (args) => shiftMonths(dateOf(args[0]), wholeOf(args[1]), false) ?? fail('#NUM!'),
		EOMONTH: (args) => shiftMonths(dateOf(args[0]), wholeOf(args[1]), true) ?? fail('#NUM!'),
		DATEDIF: (args) => dateDif(dateOf(args[0]), dateOf(args[1]), textOf(args[2])) ?? fail('#NUM!'),

		// These only ask where a cell is, never what is in it, so =ROW(A1) in A1 is fine.
		ROW: (args) => (args[0] ? areaOf(args[0]).top : rowOf[current]) + 1,
		COLUMN: (args) => (args[0] ? areaOf(args[0]).left : columnOf[current]) + 1,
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
			const mode = args[4] ? wholeOf(args[4]) : 0, order = args[5] ? wholeOf(args[5]) : 1, across = keys.rows === 1 && keys.columns > 1;
			if (![0, -1, 1, 2].includes(mode) || (order !== 1 && order !== -1)) fail('#VALUE!');
			if ((across ? from.columns : from.rows) !== keys.size) fail('#VALUE!');
			const at = mode === 0 || mode === 2 ? exactly(keys, target, mode === 2, order === -1) : nearest(keys, target, mode === 1 ? -1 : 1, order === -1);
			if (at < 0) return args[3] ? evaluate(args[3]) : fail('#N/A');
			return across ? from.part(0, at, from.rows, 1) : from.part(at, 0, 1, from.columns);
		}
	};
	function ranked(args: Expr[], order: (a: number, b: number) => number) {
		const list = numbers([args[0]]).sort(order), k = Math.ceil(numberOf(args[1]));
		return k >= 1 && k <= list.length ? list[k - 1] : fail('#NUM!');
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
		return functions[name](args);
	}

	for (let cell = 0; cell < ids.length; cell++) {
		if (state[cell] === NEW) settleAll(cell);
		const result = results[cell];
		if (result instanceof Fault) errors[ids[cell]] = result.code;
		else if (shown[cell] !== undefined) {
			values[ids[cell]] = shown[cell]!;
			counts[ids[cell]] = result as number;
		} else values[ids[cell]] = result;
	}
	return { values, errors, ...(Object.keys(counts).length ? { counts } : {}) };
}
