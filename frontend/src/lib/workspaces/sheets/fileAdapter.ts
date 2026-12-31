/**
 * Spreadsheet files in and out: XLSX, ODS, CSV and TSV. The xlsx package reads and writes the archive,
 * the cells and the number codes. What it passes over (looks, colour rules, names, tables) goes through
 * excelLooks.ts and excelFormulas.ts, and what Wabi has no place for is named by losses.ts.
 */
import type { CellObject, WorkSheet } from 'xlsx';
import { zipLimits } from '../zipLimits';
import { calculate, type Calculation } from './calculate';
import { validateCfRule, type CfRule } from './conditional';
import { codeOf, lookOfCode } from './excelCodes';
import { functionsNamed, leavesAs, nameStandsFor, writtenOut, type Names } from './excelFormulas';
import { LookSheet, ruleOut } from './excelLooks';
import type { FileBook } from './fileSnapshot';
import { columnIndex, columnName, cellKey, heads, parseFormula, renderFormula, literal, FORMULA_FUNCTIONS, FormulaError, type WorkbookSnapshot, type Scalar, type CellVersion } from './formula';
import { blockOf, fillsUnknown, partsOf, placesNamed, usableMerges, type Block, type FileParts, type Zip } from './losses';
import { LOSSES, type Loss } from './lossWords';
import type { CellStyle } from './model';
import { Marks, openParts, withCountry } from './openFile';
import { findRefs } from './refText';
import { Told } from './told';
import { isoText, timeText, understand, wayOf } from './typing';
import { text } from './values';

/** `several`: a formula the file marks as one that fills more than its own cell. */
export interface ImportedCell { r: number; c: number; input: string; literal?: Scalar; cached?: Scalar; style?: CellStyle; several?: true }
export type { Block } from './losses';
export interface ImportedSheet { name: string; rows: number; columns: number; cells: ImportedCell[]; widths?: (number | undefined)[]; merges?: Block[]; rules?: { at: Block; rule: Omit<CfRule, 'id' | 'order' | 'r0' | 'r1' | 'c0' | 'c1'> }[] }
export interface ImportedWorkbook { sheets: ImportedSheet[]; left: Loss[] }
const MB = 1024 * 1024, MOST_CELLS = 50_000, MOST_RULES = 50;

// Re-exported for existing callers; the check itself is shared by all Office imports.
export { zipLimits } from '../zipLimits';

/* ---- In ---- */

/**
 * A column that holds nothing but numbers under its title can be added up. Everything else in a CSV file
 * stays the text it is: 007, a telephone number or 3/4 mean something else as a number.
 */
function numberColumns(cells: ImportedCell[], comma: boolean): void {
	const columns = new Map<number, ImportedCell[]>();
	for (const cell of cells) if (cell.input !== '') (columns.get(cell.c) ?? columns.set(cell.c, []).get(cell.c)!).push(cell);
	const point = /^-?(?:0|[1-9]\d{0,14})(?:\.\d{1,9})?$/, pattern = (sign: string) => (sign === '.' ? point : /^-?(?:0|[1-9]\d{0,14})(?:,\d{1,9})?$/);
	for (const list of columns.values()) for (const sign of comma ? ['.', ','] : ['.']) {
		const fits = (cell: ImportedCell) => pattern(sign).test(cell.input) && cell.input.replace(/\D/g, '').length <= 15;
		const below = list.filter((cell) => cell.r > 0 || fits(cell));
		if (!below.length || !below.every(fits)) continue;
		const decimals = Math.max(...below.map(({ input }) => input.split(sign)[1]?.length ?? 0));
		for (const cell of below) {
			cell.input = cell.input.replace(',', '.');
			cell.literal = Number(cell.input);
			if (decimals) cell.style = { format: 'number', precision: decimals };
		}
		break;
	}
}
function namesOf(parts: FileParts): Names {
	const names: Names = { all: new Map(), local: new Map(), tables: parts.tables };
	for (const { name, sheet, text: said } of parts.names) {
		const stands = nameStandsFor(said);
		if (!stands) continue;
		if (sheet === null) names.all.set(name.toUpperCase(), stands);
		else (names.local.get(sheet) ?? names.local.set(sheet, new Map()).get(sheet)!).set(name.toUpperCase(), stands);
	}
	return names;
}
/** The packages speak to programmers. A person gets one sentence, and the rest goes to the console. */
function checked<T>(read: () => T): T {
	try { return read(); }
	catch (error) {
		console.error('[sheets] file', error);
		throw new Told('office.sheets.file_broken');
	}
}
export async function importBook(buffer: ArrayBuffer, name: string, delimiter?: string): Promise<ImportedWorkbook> {
	if (buffer.byteLength > 12 * MB) throw new Told('office.sheets.file_large', { size: 12 });
	const ext = name.split('.').pop()?.toLowerCase();
	if (!['csv', 'tsv', 'xlsx', 'ods'].includes(ext || '')) throw new Told('office.sheets.file_kind');
	if (ext === 'xlsx' || ext === 'ods') checked(() => zipLimits(buffer));
	const XLSX = await import('xlsx'), delimited = ext === 'csv' || ext === 'tsv', separator = delimiter || (ext === 'tsv' ? '\t' : ',');
	let written: string | ArrayBuffer = buffer;
	if (delimited) try { written = new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { throw new Told('office.sheets.file_utf8'); }
	const open = ext === 'ods' ? checked(() => {
		const zip = XLSX.CFB.read(new Uint8Array(buffer), { type: 'array' }) as Zip, marks = new Marks();
		let parts = openParts(''), settings = '';
		written = withParts(XLSX.CFB, zip, { 'settings.xml': (xml) => (settings = xml), 'content.xml': (xml) => { parts = openParts(xml, settings); return marks.hideIn(xml); }, 'styles.xml': (xml) => marks.hideIn(xml) });
		return { ...parts, marks };
	}) : null;
	const book = checked(() => XLSX.read(written, { type: delimited ? 'string' : 'array', raw: delimited, cellFormula: true, cellDates: false, cellNF: true, cellStyles: !delimited, sheetStubs: !delimited, bookVBA: false, bookFiles: false, FS: separator, sheetRows: 10001, xlfn: true }));
	const parts = ext === 'xlsx' ? partsOf(XLSX.CFB.read(new Uint8Array(buffer), { type: 'array' }) as Zip) : null, names = parts && namesOf(parts);
	const sheetNames = book.SheetNames.filter((one) => (book.Sheets[one] as WorkSheet & { '!type'?: string })['!type'] !== 'chart');
	if (!sheetNames.length || sheetNames.length > 20) throw new Told('office.sheets.file_sheets', { count: 20 });
	const days = book.Workbook?.WBProps?.date1904 ? 1462 : 0;
	let count = 0, blanks = 0, unruly = 0, unmerged = 0;
	const apart: string[] = [];
	const sheets: ImportedSheet[] = sheetNames.map((sheetName) => {
		const sheet = book.Sheets[sheetName], part = parts?.sheets.find((one) => one.name === sheetName), full = XLSX.utils.decode_range(sheet['!fullref'] || sheet['!ref'] || 'A1');
		const cells: ImportedCell[] = [];
		if (open) for (const address of Object.keys(sheet)) {
			const cell = sheet[address] as CellObject;
			if (address.startsWith('!')) continue;
			if (cell.f) cell.f = open.marks.show(cell.f);
			if (cell.z) cell.z = withCountry(cell.z) as string;
		}
		let lastRow = 0, lastColumn = 0;
		for (const address of Object.keys(sheet)) {
			if (address.startsWith('!')) continue;
			const { r, c } = XLSX.utils.decode_cell(address), cell = sheet[address] as CellObject & { F?: string };
			const { code, ...shown } = delimited ? {} as CellStyle : lookOfCode(cell.z), look = part ? parts!.looks[part.numbers.get(address) ?? 0] : undefined;
			const style: CellStyle = { ...look, ...shown, ...(code ? { code } : {}) };
			if (cell.t === 's') cell.v = part?.texts.get(address) ?? cell.v;
			let value: Scalar = cell.t === 'e' ? (cell.w ?? '#VALUE!') : typeof cell.v === 'number' || typeof cell.v === 'boolean' || typeof cell.v === 'string' ? cell.v : null;
			if (days && typeof value === 'number' && ['date', 'datetime'].includes(shown.format ?? '')) value += days;
			// Delimited text never acquires executable formula semantics from a parser heuristic.
			let formula = delimited ? null : part?.filled.get(address) ?? cell.f ?? null, several = false;
			if (cell.F) {
				// The cell a formula stands in, or one it fills: those come back by themselves if Wabi can work the formula out.
				const source = formula ? cell : (sheet[cell.F.split(':')[0]] as CellObject | undefined), known = functionsNamed(String(source?.f ?? '?(')).every((one) => FORMULA_FUNCTIONS.has(one.replace(/^(?:_XLFN\.)?(?:_XLWS\.)?/, '')));
				if (!formula && known) value = null;
				else if (formula && known) several = true;
				else if (!formula || fillsUnknown(formula, cell.F)) formula = null;
			}
			if (value === null && !formula) {
				// Of an empty cell only what can be seen, or what tells how a number typed there will look.
				if (!Object.keys(style).length || r >= 10000 || c >= 256 || ++blanks > MOST_CELLS) continue;
				cells.push({ r, c, input: '', style });
				continue;
			}
			if (r >= 10000 || c >= 256) throw new Told('office.sheets.file_grid', { sheet: sheetName, rows: 10000, columns: 256 });
			if (++count > MOST_CELLS) throw new Told('office.sheets.file_cells', { count: MOST_CELLS });
			lastRow = Math.max(lastRow, r); lastColumn = Math.max(lastColumn, c);
			const input = formula ? `=${names ? writtenOut(formula, sheetName, r, names) : formula.replace(/_xlfn\.(?:_xlws\.)?/gi, '')}` : cell.t === 'e' && value === '#N/A' ? '=NA()' : text(value);
			cells.push({ r, c, input, ...(input.startsWith('=') && (formula || cell.t === 'e') ? (value === null ? {} : { cached: value }) : { literal: delimited ? String(value) : value }), ...(several ? { several: true as const } : {}), ...(Object.keys(style).length ? { style } : {}) });
		}
		if (part ? part.beyond : full.e.r >= 10000) throw new Told('office.sheets.file_grid', { sheet: sheetName, rows: 10000, columns: 256 });
		if (delimited) numberColumns(cells, separator === ';');
		const widths = delimited ? undefined : (open?.widths.get(sheetName) ?? ((sheet['!cols'] || []) as { wpx?: number }[]).map((column) => column?.wpx)).slice(0, 256).map((width) => (typeof width === 'number' ? Math.max(60, Math.min(600, Math.round(width))) : undefined));
		const joined = (sheet['!merges'] ?? []).map(({ s, e }): Block => [s.r, s.c, e.r, e.c]), merges = part?.merges ?? usableMerges(joined);
		if (!part) unmerged += joined.length - merges.length;
		// Joined cells come apart where something stands under them, which only a program can have put there.
		const under = new Set(cells.filter((cell) => cell.input !== '').flatMap((cell) => merges.filter(([r0, c0, r1, c1]) => (cell.r > r0 || cell.c > c0) && cell.r >= r0 && cell.r <= r1 && cell.c >= c0 && cell.c <= c1)));
		for (const one of under) apart.push(`${sheetNames.length > 1 ? `${sheetName}!` : ''}${columnName(one[1])}${one[0] + 1}`);
		for (const cell of cells) if (cell.input === '') { const inside = merges.find(([r0, c0, r1, c1]) => cell.r >= r0 && cell.r <= r1 && cell.c >= c0 && cell.c <= c1); if (inside || cell.style?.fill || cell.style?.border) { lastRow = Math.max(lastRow, cell.r); lastColumn = Math.max(lastColumn, cell.c); } }
		// A rule for cells that are still empty needs those cells, as a sum does (makeRoom).
		const ruled = (part?.rules ?? []).map(({ area }) => blockOf(area)).filter((at) => at !== null && at[2] < 1000 && at[3] < 52) as Block[];
		const rows = Math.max(100, lastRow + 1, ...[...merges, ...ruled].map(([, , r]) => r + 1)), columns = Math.max(20, lastColumn + 1, ...[...merges, ...ruled].map(([, , , c]) => c + 1));
		const usual = part?.width;
		if (widths && usual) for (let c = 0; c < columns; c++) widths[c] ??= Math.max(60, Math.min(600, Math.round(usual)));
		const rules = (part?.rules ?? []).flatMap(({ area, rule }) => {
			const at = blockOf(area);
			try { validateCfRule(rule); } catch { unruly++; return []; }
			if (!at || at[0] >= rows || at[1] >= columns) { unruly++; return []; }
			return [{ at: [Math.min(at[0], rows - 1), Math.min(at[1], columns - 1), Math.min(at[2], rows - 1), Math.min(at[3], columns - 1)] as Block, rule }];
		});
		unruly += rules.splice(MOST_RULES).length;
		return { name: sheetName, rows, columns, cells: cells.filter((cell) => cell.r < rows && cell.c < columns), ...(widths?.some(Boolean) ? { widths } : {}), ...(merges.length ? { merges } : {}), ...(rules.length ? { rules } : {}) };
	});
	if (!delimited) makeRoom(sheets);
	const results = ext === 'xlsx' || ext === 'ods' ? notWorkedOut(sheets) : [];
	const left: Loss[] = [...(parts?.left.filter(({ what }) => what !== 'colors' || !unruly) ?? open?.left ?? []), ...(unruly ? [{ what: 'colors' as const, count: unruly + (parts?.left.find(({ what }) => what === 'colors')?.count ?? 0) }] : []), ...(results.length ? [{ what: 'results' as const, count: results.length, where: placesNamed(results) }] : []), ...(apart.length ? [{ what: 'apart' as const, count: apart.length, where: placesNamed(apart) }] : []), ...(unmerged ? [{ what: 'unmerged' as const, count: unmerged }] : [])];
	return { sheets, left: inOrder(left) };
}
/** A sum down to row 500 needs a row 500, also when only three are filled so far. Every row has its price for a weak line, so not without end. */
function makeRoom(sheets: ImportedSheet[]): void {
	const named = new Map(sheets.map((sheet) => [sheet.name.toLowerCase(), sheet]));
	for (const { sheet, input, literal } of sheets.flatMap((sheet) => sheet.cells.map((cell) => ({ sheet, ...cell })))) {
		if (literal !== undefined || !input.startsWith('=')) continue;
		let target: ImportedSheet | undefined = sheet, end = -1;
		for (const ref of findRefs(input)) {
			// Data!A1:A500: the second half means the same sheet.
			if (ref.sheet) target = named.get(ref.sheet.slice(0, -1).replace(/^'|'$/g, '').replaceAll("''", "'").toLowerCase()); else if (input[ref.start - 1] !== ':' || ref.start - 1 !== end) target = sheet;
			end = ref.end;
			const column = columnIndex(ref.col) + 1;
			if (target && ref.row <= 1000 && column <= 52) { target.rows = Math.max(target.rows, ref.row); target.columns = Math.max(target.columns, column); }
		}
	}
}
const ORDER = Object.keys(LOSSES);
const inOrder = (left: Loss[]) => left.sort((a, b) => ORDER.indexOf(a.what) - ORDER.indexOf(b.what));
/** The formulas that will show their last result, because Wabi doesn't know a part of them. */
function notWorkedOut(sheets: ImportedSheet[]): string[] {
	const axis = (count: number) => Array.from({ length: count }, (_, i) => ({ id: String(i), position: i }));
	const book: WorkbookSnapshot = { sheets: sheets.map(({ name, rows, columns }, i) => ({ id: String(i), name, rows: axis(rows), columns: axis(columns), cells: {} })) };
	return sheets.flatMap(({ name, cells }, i) => cells.filter(({ input, literal }) => {
		if (literal !== undefined || !input.startsWith('=')) return false;
		try { parseFormula(input, book, String(i)); return false; } catch { return true; }
	}).map(({ r, c }) => `${sheets.length > 1 ? `${name}!` : ''}${columnName(c)}${r + 1}`));
}

/* ---- Out ---- */

export function safeText(value: Scalar): string {
	return typeof value === 'string' && /^[\s\u0000-\u001f]*[=+@\-]/u.test(value) ? "'" + value : text(value);
}
/** Where a program may cut a text file that this one didn't mean, and something that would then begin as a formula. "- milk" on a line of its own is none. */
const CUTS = /([,;\t\r\n])((?:[^\S,;\t\r\n]|")*)(?=[=@]|[+-][^,;\t\r\n]*(?:[(|[]|!\S))/gu;
/** The cells as a text file. Some programs cut at ; also where another sign was meant, so what holds any of these signs stands in quotes. */
function textFile(sheet: WorkSheet, range: (area: string) => { e: { r: number; c: number } }, sign: string): string {
	const { e } = range(sheet['!ref'] ?? 'A1');
	return Array.from({ length: e.r + 1 }, (_, r) => Array.from({ length: e.c + 1 }, (_, c) => {
		const said = String((sheet[`${columnName(c)}${r + 1}`] as CellObject | undefined)?.v ?? '').replace(CUTS, (all, cut: string, room: string) => (cut === sign ? all : `${cut}${room}'`));
		// Excel takes a file that begins with ID for another kind.
		return /[",;\t\r\n]/.test(said) || (!r && !c && said.startsWith('ID')) ? `"${said.replaceAll('"', '""')}"` : said;
	}).join(sign)).join('\n');
}
/** Excel reads _x0041_ as the letter A, unless its first sign is written that way itself. */
const uncoded = (words: string) => words.replace(/_(x)(?=[0-9a-f]{4}_)/gi, '_x005F_$1');
/** An OpenDocument text has no room for signs below the blank: the package would write _x000d_, and people would read that. */
const plainSigns = (words: string) => words.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const ERRORS: Record<string, number> = { '#NULL!': 0x00, '#DIV/0!': 0x07, '#VALUE!': 0x0f, '#REF!': 0x17, '#NAME?': 0x1d, '#NUM!': 0x24, '#N/A': 0x2a };
type OutCell = CellObject & { F?: string; D?: boolean };
const typed = (value: Scalar): CellObject => ({ t: typeof value === 'number' ? 'n' : typeof value === 'boolean' ? 'b' : 's', v: value ?? '' });

export interface Exported { type: string; bytes: ArrayBuffer; left: Loss[] }
/** The file, and what it doesn't hold. `original`: the Excel file this spreadsheet came from. */
export async function exportBook(source: FileBook, format: string, activeId: string, original?: ArrayBuffer): Promise<Exported> {
	if (!['csv', 'tsv', 'xlsx', 'ods'].includes(format)) throw new Error('Unsupported export format');
	const XLSX = await import('xlsx'), calculated = calculate(source), output = XLSX.utils.book_new(), flat = format === 'csv' || format === 'tsv';
	// The names a file allows, given first: formulas have to use them too.
	// Excel keeps "History" for itself, and reads _x1024_ in a name as one letter.
	const taken = new Set(['history']), safeNames = source.sheets.map((sheet) => {
		const name = sheet.name.replace(/[\\/?*[\]:\u0000-\u001f]|_(?=x[0-9a-f]{4}_)/gi, ' ').replace(/^[\s']+/, '').slice(0, 31).replace(/[\s']+$/, '') || 'Sheet';
		let safe = name, number = 1;
		while (taken.has(safe.toLowerCase())) safe = `${name.slice(0, 26).trimEnd()} ${number++}`;
		taken.add(safe.toLowerCase());
		return safe;
	});
	// A formula Wabi keeps as text says what was there when it came. It doesn't know about moved cells, and one that names a sheet not about other names.
	const otherNames = !!source.renamed || source.sheets.some((sheet, i) => sheet.name !== safeNames[i]), outdated = (version?: CellVersion) => !!source.moved || (otherNames && !!version?.input.includes('!'));
	const book: FileBook = { ...source, sheets: source.sheets.map((sheet, i) => ({ ...sheet, name: safeNames[i] })) }, looks = new LookSheet(), numbers: Map<string, number>[] = [], rules: string[] = [];
	const texts: string[] = [], results: string[] = [], formats: string[] = [], hidden = new Marks(), fills = filledBlocks(calculated);
	let left: Loss[] = [];
	for (const sheet of book.sheets) {
		if (flat && sheet.id !== activeId) continue;
		const ws: WorkSheet = {}, own = new Map<string, number>(), place = (r: number, c: number) => `${book.sheets.length > 1 ? `${sheet.name}!` : ''}${columnName(c)}${r + 1}`;
		const widths: number[] = [];
		let lastRow = 0, lastColumn = 0;
		for (let r = 0; r < sheet.rows.length; r++) for (let c = 0; c < sheet.columns.length; c++) {
			const key = cellKey(sheet.rows[r].id, sheet.columns[c].id), id = `${sheet.id}/${key}`, versions = heads(sheet.cells[key] || []);
			let style = sheet.styles?.[key] ?? {};
			if (versions.length > 1) throw new Told('office.sheets.export_conflict', { cell: `${sheet.name}, ${columnName(c)}${r + 1}` });
			const version = versions[0], error = calculated.errors[id], value = calculated.values[id] ?? null, address = columnName(c) + (r + 1);
			let cell: OutCell | undefined;
			if (flat) {
				if (version || value !== null) cell = { t: 's', v: error ? safeText(error) : typeof value === 'number' ? numberInText(value, style) : calculated.counts?.[id] === undefined ? safeText(value) : String(value) };
			} else if (version || value !== null) {
				// "1,200" that counts as a number leaves as one, with a format that shows it that way. Excel would step over a text.
				const counts = version && !version.expression ? calculated.counts?.[id] : undefined, read = counts === undefined ? undefined : understand(String(value), wayOf('en-US'), style);
				const number = read && Number(read.input) === counts ? counts : undefined;
				if (number !== undefined) style = { ...style, ...read!.style };
				const made: Made = number !== undefined ? { cell: typed(number), as: 'value' } : officeCell(version, book, sheet.id, calculated.counts?.[id] ?? value, error, format, outdated(version));
				cell = made.cell;
				if (cell.f && format === 'ods') cell.f = hidden.hide(cell.f);
				if (cell.f && format === 'xlsx') cell.f = uncoded(cell.f);
				if (typeof cell.v === 'string') cell.v = format === 'xlsx' ? uncoded(cell.v) : plainSigns(cell.v);
				if (made.as === 'text') texts.push(place(r, c));
				if (made.as === 'result') results.push(place(r, c));
				if (cell.f && (fills.has(id) || made.ranges)) {
					const [rows, columns] = fills.get(id)?.(sheet) ?? [1, 1];
					cell.F = `${address}:${columnName(c + columns - 1)}${r + rows}`;
					if (format === 'xlsx') cell.D = true;
				}
			}
			const styled = !flat && Object.keys(style).length > 0;
			if (!cell && !styled) continue;
			if (!flat) {
				const seen = calculated.counts?.[id] ?? value, code = codeOf(style, seen);
				if (!sheet.widths?.[sheet.columns[c].id]) widths[c] = Math.max(widths[c] ?? 100, roomFor(seen, style));
				if (format === 'xlsx') {
					const number = looks.number(style, seen);
					if (number) own.set(address, number);
					cell ??= { t: 'z' };
					cell.z = 'General';
				} else if (code !== 'General') {
					let mark = hidden.format(code);
					if (mark === null) {
						formats.push(place(r, c));
						mark = hidden.format(codeOf({ ...style, code: undefined }, seen));
					}
					cell ??= { t: 's', v: '' };
					cell.z = mark ?? 'General';
				}
				if (!cell) continue;
			}
			ws[address] = cell;
			if (cell.t !== 'z' || style.fill || style.border) { lastRow = Math.max(lastRow, r); lastColumn = Math.max(lastColumn, c); }
		}
		for (const joined of sheet.merges ?? []) { lastRow = Math.max(lastRow, joined.r1); lastColumn = Math.max(lastColumn, joined.c1); }
		ws['!ref'] = `A1:${columnName(lastColumn)}${lastRow + 1}`;
		if (!flat) {
			for (const address of Object.keys(ws)) if (!address.startsWith('!')) { const { r, c } = XLSX.utils.decode_cell(address); if (r > lastRow || c > lastColumn) delete ws[address]; }
			ws['!cols'] = sheet.columns.slice(0, lastColumn + 1).map((column, c) => ({ wpx: sheet.widths?.[column.id] ?? widths[c] ?? 100 }));
			if (sheet.merges?.length) ws['!merges'] = sheet.merges.map(({ r0, c0, r1, c1 }) => ({ s: { r: r0, c: c0 }, e: { r: r1, c: c1 } }));
			numbers.push(own);
			rules.push((sheet.rules ?? []).map(({ rule, r0, c0, r1, c1 }, order) => {
				const cell = `${columnName(c0)}${r0 + 1}`;
				return ruleOut(rule, `${cell}:${columnName(c1)}${r1 + 1}`, cell, looks.rule(rule), order + 1);
			}).join(''));
		}
		XLSX.utils.book_append_sheet(output, ws, sheet.name);
	}
	if (!output.SheetNames.length) throw new Told('office.sheets.sheet_gone');
	if (flat) left = leftOutOfText(source, activeId);
	if (flat) return { type: 'text/plain;charset=utf-8', bytes: new TextEncoder().encode(textFile(output.Sheets[output.SheetNames[0]], XLSX.utils.decode_range, format === 'tsv' ? '\t' : ',')).buffer as ArrayBuffer, left };
	let bytes = XLSX.write(output, { type: 'array', bookType: format as 'xlsx' | 'ods', compression: true }) as ArrayBuffer;
	if (format === 'xlsx') bytes = withLooks(XLSX.CFB, bytes, looks, numbers, rules);
	else bytes = withParts(XLSX.CFB, XLSX.CFB.read(new Uint8Array(bytes), { type: 'array' }) as Zip, { 'content.xml': (xml) => hidden.showIn(xml) });
	if (original) try {
		const zip = XLSX.CFB.read(new Uint8Array(original), { type: 'array' }) as Zip, open = textOf(zip, 'content.xml');
		left = open === null ? partsOf(zip).left : openParts(open, textOf(zip, 'settings.xml') ?? '').left;
	} catch { /* Not a file with parts: nothing to name. */ }
	else if (source.opened) left.push({ what: 'elsewhere' });
	const charts = source.sheets.reduce((sum, sheet) => sum + (sheet.charts ?? 0), 0), renamed = source.sheets.filter((sheet, i) => sheet.name !== safeNames[i]).map((sheet) => sheet.name);
	const add = (what: Loss['what'], places: string[]) => { if (places.length) left.push({ what, count: places.length, where: placesNamed(places) }); };
	const apart = book.sheets.flatMap((sheet) => (sheet.apart ?? []).map((place) => `${book.sheets.length > 1 ? `${sheet.name}!` : ''}${place}`));
	add('texts', texts); add('ranges', results); add('apart', apart); add('sheetNames', renamed);
	if (formats.length) { left = left.filter(({ what }) => what !== 'formats'); add('formats', formats); }
	if (charts) left.push({ what: 'ownCharts', count: charts });
	if (format === 'ods') {
		if (source.sheets.some(isDressed) && !left.some(({ what }) => what === 'looks')) left.push({ what: 'looks' });
		if (source.sheets.some((sheet) => sheet.rules?.length)) left.push({ what: 'rules' });
	}
	return { type: 'application/octet-stream', bytes, left: inOrder(left) };
}
const LOOKS = ['bold', 'italic', 'underline', 'color', 'fill', 'border', 'align', 'wrap'] as const;
const isDressed = (sheet: FileBook['sheets'][number]) => Object.values(sheet.styles ?? {}).some((style) => LOOKS.some((look) => style[look]));
/** A text file holds the values of one sheet. */
function leftOutOfText({ sheets }: FileBook, activeId: string): Loss[] {
	const sheet = sheets.find((one) => one.id === activeId)!, others = sheets.filter((one) => one !== sheet).map((one) => one.name);
	const formulas = Object.values(sheet.cells).filter((versions) => { const [version] = heads(versions); return version && version.literal === undefined && version.input.startsWith('='); }).length;
	return inOrder([
		...(others.length ? [{ what: 'otherSheets' as const, where: placesNamed(others) }] : []), ...(formulas ? [{ what: 'formulas' as const, count: formulas }] : []),
		...(isDressed(sheet) ? [{ what: 'looks' as const }] : []), ...(sheet.merges?.length ? [{ what: 'merges' as const }] : []), ...(sheet.rules?.length ? [{ what: 'rules' as const }] : []), ...(sheet.charts ? [{ what: 'ownCharts' as const, count: sheet.charts }] : [])
	]);
}
/** Excel shows ##### where a day or an amount doesn't fit, so a column nobody sized gets the room. */
function roomFor(value: Scalar, { format, precision, currency }: CellStyle): number {
	if (typeof value !== 'number' || !format || format === 'general' || format === 'text') return 0;
	const whole = String(Math.trunc(Math.abs(value))).length, letters = format === 'date' ? 12 : format === 'datetime' ? 19 : format === 'time' ? 9
		: Math.ceil((whole * 4) / 3) + (precision ?? 2) + 2 + (format === 'currency' ? (currency ?? 'USD').length + 1 : 0);
	return Math.min(260, letters * 8 + 20);
}
/** Days and times the way every program reads them; other numbers with the decimals they are shown with. */
function numberInText(value: number, style: CellStyle): string {
	if (style.format === 'date' || style.format === 'datetime') return isoText(value, style.format === 'datetime');
	if (style.format === 'time') return timeText(value);
	const full = text(value), shown = style.format === 'number' && style.precision !== undefined && Math.abs(value) < 1e15 ? value.toFixed(style.precision) : full;
	// 2.50 stays 2.50. A number that shows shorter than it is leaves in full, so nothing gets lost.
	return Number(shown) === Number(full) ? shown : full;
}
/** Which formula fills how many rows and columns. */
function filledBlocks(calculated: Calculation): Map<string, (sheet: FileBook['sheets'][number]) => [number, number]> {
	const cells = new Map<string, string[]>();
	for (const [cell, from] of Object.entries(calculated.filled ?? {})) (cells.get(from) ?? cells.set(from, []).get(from)!).push(cell);
	return new Map([...cells].map(([from, list]) => [from, (sheet: FileBook['sheets'][number]): [number, number] => {
		const rows = new Map(sheet.rows.map((row, i) => [row.id, i])), columns = new Map(sheet.columns.map((column, i) => [column.id, i]));
		const at = (id: string) => { const [row, column] = id.slice(sheet.id.length + 1).split('|'); return [rows.get(row) ?? 0, columns.get(column) ?? 0]; }, [r, c] = at(from);
		return [Math.max(...list.map((id) => at(id)[0])) - r + 1, Math.max(...list.map((id) => at(id)[1])) - c + 1];
	}]));
}
interface Made { cell: OutCell; as: 'formula' | 'value' | 'result' | 'text'; ranges?: boolean }
/** One cell for a file. Only a formula that merely calculates leaves as one. */
export function officeCell(version: CellVersion | undefined, book: WorkbookSnapshot, sheetId: string, value: Scalar, error: string | undefined, format = 'xlsx', moved = false): Made {
	const result = (): OutCell => {
		if (!error) return typed(value);
		// An error of Wabi's own means nothing to Excel, which works the formula out by itself. OpenDocument has no error cells.
		return format === 'ods' ? { t: 's', v: error } : ERRORS[error] === undefined ? { t: 'z' } : { t: 'e', v: ERRORS[error] };
	};
	// A cell that another cell's formula fills.
	if (!version) return { cell: result(), as: 'value' };
	if (version.literal !== undefined) return { cell: typed(version.literal), as: 'value' };
	if (!version.expression && !version.parseError && !version.input.startsWith('=')) return { cell: typed(literal(version.input)), as: 'value' };
	const leaves = leavesAs(version, book, sheetId, format, moved);
	if (leaves === 'text') return { cell: { t: 's', v: version.expression ? renderText(version, book, sheetId) : version.input }, as: 'text' };
	if (leaves === 'result') return { cell: typed(version.cached ?? null), as: 'result' };
	return { cell: { ...result(), f: leaves.formula }, as: 'formula', ranges: leaves.ranges };
}
const renderText = (version: CellVersion, book: WorkbookSnapshot, sheetId: string) => {
	try { return renderFormula(version.expression!, book, sheetId); } catch (error) { if (error instanceof FormulaError) return version.input; throw error; }
};
type Archive = { read(data: Uint8Array, options: object): unknown; write(zip: unknown, options: object): ArrayLike<number> };
const entryOf = (zip: Zip, path: string) => zip.FileIndex[zip.FullPaths.indexOf(zip.FullPaths[0] + path)];
const textOf = (zip: Zip, path: string): string | null => { const content = entryOf(zip, path)?.content; return content ? new TextDecoder().decode(Uint8Array.from(content)) : null; };
/** The file with some of its parts changed. */
function withParts(CFB: Archive, zip: Zip, edits: Record<string, (xml: string) => string>): ArrayBuffer {
	for (const [path, edit] of Object.entries(edits)) {
		const text = textOf(zip, path);
		if (text === null) continue;
		const bytes = new TextEncoder().encode(edit(text));
		Object.assign(entryOf(zip, path), { content: bytes, size: bytes.length });
	}
	return Uint8Array.from(CFB.write(zip, { fileType: 'zip', type: 'array', compression: true })).buffer as ArrayBuffer;
}
/** Puts the looks and colour rules into the finished file. */
function withLooks(CFB: Archive, file: ArrayBuffer, looks: LookSheet, numbers: Map<string, number>[], rules: string[]): ArrayBuffer {
	const edits = numbers.map((own, i): [string, (xml: string) => string] => [`xl/worksheets/sheet${i + 1}.xml`, (xml) => {
		const cells = xml.replace(/<c r="([A-Z]+\d+)"(?: s="\d+")?/g, (_, address: string) => `<c r="${address}"${own.has(address) ? ` s="${own.get(address)}"` : ''}`);
		if (!rules[i]) return cells;
		// The order of the parts is fixed: colour rules come right after the merged cells, or after the cells.
		const before = ['</mergeCells>', '</sheetData>', '<sheetData/>'].find((tag) => cells.includes(tag))!, at = cells.lastIndexOf(before) + before.length;
		return cells.slice(0, at) + rules[i] + cells.slice(at);
	}]);
	return withParts(CFB, CFB.read(new Uint8Array(file), { type: 'array' }) as Zip, { ...Object.fromEntries(edits), 'xl/styles.xml': () => String(looks) });
}
