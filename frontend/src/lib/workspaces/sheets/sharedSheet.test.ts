/**
 * Everything this app can put into a spreadsheet, as the server gets to see it. The server's own test
 * (workspace_sheets.rs) reads the same file, so the two can't drift apart: a new function, cell style or
 * colour rule changes the file here, and a server that would refuse it fails there.
 *
 * After a change on purpose, write it anew:
 *   WABI_WRITE_SHARED_SHEET=1 bun test src/lib/workspaces/sheets/sharedSheet.test.ts
 */
import { expect, spyOn, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import * as Y from 'yjs';
import { addChart, CHART_KINDS } from './charts';
import { CF_OPS } from './conditional';
import { HARMLESS } from './excelFormulas';
import { FORMULA_FUNCTIONS, parseFormula, type CellVersion } from './formula';
import { addCfRule, addSheet, axes, fill, insertAxis, removeAxis, removeCfRule, removeSheet, renameSheet, reorderRows, reorderSheet, setCell, setCells, setColumnWidth, setStyle, snapshot, type CellStyle } from './model';
import { joinCells } from './merges';
import { fitsShared, limitTo } from './sharedLimits';

const FILE = new URL('../../../../../core/crates/wabi-server/tests/fixtures/shared_sheet.json', import.meta.url);
/** Written out in full: a new field or format doesn't compile until it is here. */
const DRESSED: Required<CellStyle> = { bold: true, italic: true, underline: true, format: 'currency', align: 'right', fill: '#fff3b0', color: '#9C0006', wrap: true, border: true, precision: 10, currency: 'THB', code: '[$฿-41E]#,##0.0000000000' };
const PLAIN: CellStyle = { bold: false, italic: false, underline: false, fill: '', color: '', border: false, wrap: false, format: 'general' };
const FORMATS = Object.keys({ general: 1, number: 1, percent: 1, currency: 1, text: 1, date: 1, time: 1, datetime: 1 } satisfies Record<NonNullable<CellStyle['format']>, 1>) as NonNullable<CellStyle['format']>[];
const by = 'the app';

function everything(): Y.Doc {
	const doc = new Y.Doc(), data = doc.getMap<unknown>('data');
	data.set('schema', 1);
	data.set('sheets', new Y.Map());
	const main = addSheet(data, 'Sheet 1', 12, 5), other = addSheet(data, 'Tom’s', 2, 2), gone = addSheet(data, 'Gone', 1, 1);
	renameSheet(data, other.id, "Tom's ไทย", by);
	limitTo(data, new Set(['functions', 'underline', 'color', 'colorRules', 'times', 'whole', 'charts', 'merges', 'codes']));
	const rows = axes(main.sheet, 'rows').map((row) => row.id), columns = axes(main.sheet, 'columns').map((column) => column.id);
	let filled = 0;
	const next = () => ({ row: rows[filled % rows.length], column: columns[Math.floor(filled++ / rows.length)] });
	const type = (input: string) => { const { row, column } = next(); setCell(data, main.id, row, column, input, by); };
	const formula = (input: string) => { expect(() => parseFormula(input, snapshot(data), main.id)).not.toThrow(); type(input); };
	/** The longest of its kind that still goes into a shared spreadsheet. */
	const longest = (make: (size: number) => string) => {
		for (let size = 1; ; size++) {
			try { if (fitsShared(parseFormula(make(size + 1), snapshot(data), main.id))) continue; } catch { /* Too long for the parser. */ }
			return make(size);
		}
	};

	for (const input of ['5', '-1.5e-7', "'00123", 'ไทย\nline two', 'TRUE', '']) type(input);
	const names = [...FORMULA_FUNCTIONS];
	for (let at = 0; at < names.length; at += 40) formula(`=SUM(${names.slice(at, at + 40).map((name) => `${name}()`).join()})`);
	formula('=SUM(A1+1,A1-1,A1*2,A1/2,A1^2,A1&"x",A1=1,A1<>1,A1<1,A1>1,A1<=1,A1>=1,-A1,+A1,5%,TRUE,FALSE,"say ""hi""",1.5E-7)');
	formula(`=SUM($A$1,A$1,$A1,A1:B3,$A$1:B$3,'Tom''s ไทย'!B2)`);
	formula(`=SUM(A:B,$C:$C,1:3,'Tom''s ไทย'!$1:2)`);
	formula(longest((size) => '=' + Array(size).fill('1').join('+')));
	formula(longest((size) => `=${'ABS('.repeat(size)}SUM(A1:B2)${')'.repeat(size)}`));
	// What Wabi can't read stays as it was typed.
	for (const input of ['=FOO(1)', '=1+', '=ZZZ99', '=' + Array(300).fill('1').join('+')]) type(input);
	// Filled past the edge: the reference is gone for good.
	const { row, column } = next(), below = next();
	setCell(data, main.id, below.row, below.column, '=A1+1', by);
	const at = (id: string, list: string[]) => list.indexOf(id);
	fill(data, main.id, { r: at(below.row, rows), c: at(below.column, columns) }, { r: at(row, rows), c: at(column, columns) }, by);
	setCells(data, main.id, [{ ...next(), input: '1' }, { ...next(), input: '=A1' }], by);
	// Two people in one cell, and somebody who chooses.
	const both = next();
	for (const input of ['mine', 'theirs']) setCell(data, main.id, both.row, both.column, input, by, undefined, []);
	setCell(data, main.id, both.row, both.column, 'ours', by);
	// A file from Excel, as SheetsWorkspace stores it.
	const ops = main.sheet.get('ops') as Y.Map<CellVersion>;
	const imported = (version: Partial<CellVersion>) => { const id = crypto.randomUUID(), { row, column } = next(); ops.set(id, { id, cell: `${row}|${column}`, input: '', parents: [], imported: true, ...version }); };
	imported({ input: '=FOO(A1)', cached: 5, parseError: '#UNSUPPORTED!' });
	imported({ input: '=XIRR(A1:A2,B1:B2)', cached: 0.1, expression: parseFormula('=XIRR(A1:A2,B1:B2)', snapshot(data), main.id, undefined, HARMLESS) });
	imported({ input: '=A1', cached: null, expression: parseFormula('=A1', snapshot(data), main.id) });
	for (const literal of ['=1+1', 0, false]) imported({ input: String(literal), literal });

	const cell = (index: number) => [{ row: rows[index], column: columns[0] }];
	setStyle(data, main.id, cell(0), DRESSED, by);
	setStyle(data, main.id, cell(1), DRESSED, by);
	setStyle(data, main.id, cell(1), PLAIN, by);
	FORMATS.forEach((format, index) => setStyle(data, main.id, cell(2 + index), { format }, by));
	(['left', 'center'] as const).forEach((align, index) => setStyle(data, main.id, cell(8 + index), { align }, by));

	const corners = { r0: rows[3], r1: rows[1], c0: columns[0], c1: columns[1] };
	for (const { op, args, numeric } of CF_OPS) addCfRule(data, main.id, { ...corners, op, a: args ? (numeric ? '-1.5' : 'ไทย') : undefined, b: args === 2 ? '2e3' : undefined, fill: '#ffc7ce', color: undefined, bold: undefined }, by);
	addCfRule(data, main.id, { ...corners, op: 'empty', color: '#9c0006' }, by);
	addCfRule(data, main.id, { ...corners, op: 'eq', a: 'x'.repeat(200), bold: true }, by);
	removeCfRule(data, main.id, addCfRule(data, main.id, { ...corners, op: 'error', bold: true }, by).id, by);

	for (const kind of CHART_KINDS) addChart(data, main.id, { ...corners, kind, ...(kind === 'line' ? { turned: true } : {}) }, by);
	joinCells(data, main.id, corners, by);

	insertAxis(data, main.id, 'rows', 0, by);
	insertAxis(data, main.id, 'columns', 2, by);
	removeAxis(data, main.id, 'rows', rows[11], by);
	removeAxis(data, main.id, 'columns', columns[4], by);
	reorderRows(data, main.id, axes(main.sheet, 'rows').map((row) => row.id).reverse(), by);
	// Typed in one's own way, each with its format.
	for (const [index, format] of FORMATS.entries()) setCell(data, other.id, axes(other.sheet, 'rows')[0].id, axes(other.sheet, 'columns')[0].id, String(index), by, undefined, undefined, format === 'currency' ? { format, currency: 'THB', precision: 10 } : { format });
	setColumnWidth(data, main.id, columns[0], 60, by);
	setColumnWidth(data, main.id, columns[1], 600, by);
	reorderSheet(data, other.id, -1, by);
	removeSheet(data, gone.id, by);
	return doc;
}

/** One line for each row, column, cell version, style and rule. */
function lines(value: unknown, depth = 4, indent = ''): string {
	if (!depth || value === null || typeof value !== 'object') return JSON.stringify(value);
	return `{\n${Object.entries(value).map(([key, item]) => `${indent}\t${JSON.stringify(key)}: ${lines(item, depth - 1, indent + '\t')}`).join(',\n')}\n${indent}}`;
}

test('the file the server is tested with holds everything this app can store', () => {
	let made = 0;
	const ids = spyOn(crypto, 'randomUUID').mockImplementation(() => `00000000-0000-4000-8000-${String(++made).padStart(12, '0')}` as ReturnType<typeof crypto.randomUUID>);
	const doc = everything(), arrived = new Y.Doc();
	ids.mockRestore();
	Y.applyUpdate(arrived, Y.encodeStateAsUpdate(doc));
	// A field without a value travels along, and the server reads it as null.
	const seen = JSON.parse(JSON.stringify(arrived.getMap('data').toJSON(), (_, value) => value === undefined ? null : value));
	doc.destroy(); arrived.destroy();
	expect(JSON.stringify(seen)).toContain('"row":"deleted"');
	if (process.env.WABI_WRITE_SHARED_SHEET) writeFileSync(FILE, lines(seen) + '\n');
	expect(seen).toEqual(JSON.parse(readFileSync(FILE, 'utf8')));
});
