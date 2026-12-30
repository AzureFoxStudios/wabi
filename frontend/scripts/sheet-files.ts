/**
 * An Excel file goes through Wabi and back, and LibreOffice says whether both files still show the same.
 * Needs `soffice`:
 *
 *     bun scripts/sheet-files.ts
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as XLSX from 'xlsx';
import * as Y from 'yjs';
import { exportBook, importBook } from '../src/lib/workspaces/sheets/fileAdapter';
import { lookOfCode } from '../src/lib/workspaces/sheets/excelCodes';
import { fileBook, writeBook } from '../src/lib/workspaces/sheets/fileSnapshot';
import { addSheet, axes, setCell, setStyle } from '../src/lib/workspaces/sheets/model';
import { convert, HOUSEHOLD } from './household-file.mjs';

const folder = mkdtempSync(join(tmpdir(), 'sheet-files-'));
/** Every sheet as LibreOffice shows it, formats and all. */
function shown(file: string, name: string) {
	const out = join(folder, name);
	mkdirSync(out);
	convert(file, 'csv:Text - txt - csv (StarCalc):44,34,76,1,,0,false,true,false,false,false,-1', out);
	return Object.fromEntries(readdirSync(out).sort().map((one) => [one.replace(/^.*?-/, ''), readFileSync(join(out, one), 'utf8').replace(/,+$/gm, '').trimEnd()]));
}
/** What a table of values doesn't tell. */
function built(file: string) {
	const book = XLSX.read(readFileSync(file), { cellStyles: true, cellFormula: true, cellNF: true });
	return Object.fromEntries(book.SheetNames.map((name) => {
		const sheet = book.Sheets[name];
		return [name, {
			merges: (sheet['!merges'] ?? []).map(XLSX.utils.encode_range), widths: (sheet['!cols'] ?? []).slice(0, 5).map((column) => Math.round((column?.wpx ?? 0) / 4)),
			formulas: Object.keys(sheet).filter((at) => sheet[at].f).map((at) => `${at} =${sheet[at].f.replace(/'(\w+)'!/g, '$1!').toUpperCase()}`), formats: Object.keys(sheet).filter((at) => at[0] !== '!' && sheet[at].v !== undefined).map((at) => `${at} ${sheet[at].z}`)
		}];
	}));
}
try {
	const buffer = readFileSync(HOUSEHOLD), original = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length) as ArrayBuffer;
	const imported = await importBook(original, 'household.xlsx');
	console.log('what Wabi has no place for:', JSON.stringify(imported.left));
	const doc = new Y.Doc(), data = doc.getMap<unknown>('data');
	doc.transact(() => writeBook(data, imported));
	const book = fileBook(data);
	let other = 0;
	for (const format of ['xlsx', 'ods']) {
		const out = await exportBook(book, format, book.sheets[0].id, original), file = join(folder, `back.${format}`);
		writeFileSync(file, new Uint8Array(out.bytes));
		console.log(`what the ${format} file doesn't hold:`, JSON.stringify(out.left));
		const before = shown(HOUSEHOLD, `before-${format}`), after = shown(file, `after-${format}`);
		for (const name of Object.keys(before)) if (before[name] !== after[name]) { other++; console.log(`== ${format} ${name}\n-- before\n${before[name]}\n-- after\n${after[name]}`); }
		if (format === 'xlsx') {
			const [first, second] = [built(HOUSEHOLD), built(file)];
			for (const name of Object.keys(first)) for (const part of Object.keys(first[name]) as ('merges' | 'widths' | 'formulas' | 'formats')[]) {
				const [a, b] = [first[name][part], second[name]?.[part]].map((list) => JSON.stringify(list));
				if (a !== b) { other++; console.log(`== ${name}, ${part}\n-- before ${a}\n-- after  ${b}`); }
			}
		}
	}
	// What the household file doesn't have: a sheet whose name needs quotes, whole columns and rows, and every kind of number format.
	const own = new Y.Doc().getMap<unknown>('data');
	own.set('schema', 1); own.set('sheets', new Y.Map());
	const first = addSheet(own, 'Sum', 30, 6), second = addSheet(own, 'My; "plan", 2', 5, 5), place = (sheet: typeof first, r: number, c: number) => [axes(sheet.sheet, 'rows')[r].id, axes(sheet.sheet, 'columns')[c].id] as const;
	setCell(own, second.id, ...place(second, 0, 0), '20', 'check'); setCell(own, second.id, ...place(second, 1, 0), '22', 'check');
	const plan = `'My; "plan", 2'!`;
	const formulas = [`=${plan}A1*2`, `=SUM(${plan}A1:A2)`, `=SUM(${plan}A:A)`, `=SUM(${plan}1:2)`, `=IF(${plan}A1=20,"x; [.B1], y","no")`, '=ROUND(10/3,2)'];
	formulas.forEach((formula, r) => setCell(own, first.id, ...place(first, r, 0), formula, 'check'));
	const codes = ['[$฿-41E]#,##0.00', '[$€-2]\\ #,##0.00', '[$$-409]#,##0.00', '[$$-1009]#,##0.00', '[$€-407]\\ #,##0.00', 'd mmm yyyy', 'd mmm yyyy h:mm', '[$-409]d\\-mmm\\-yy;@', 'dddd d mmmm yyyy', '[h]:mm', 'h:mm:ss AM/PM', '0.0%', '#,##0;[Red]-#,##0', '0.00;(0.00);"none"', '"Total; "0', '# ?/?', '0.00E+00', '0.0,"k"', '00000', '_-* #,##0.00\\ [$kr-41D]_-'];
	codes.forEach((code, r) => { for (const [c, value] of ['46386.5', '-1234.25', '0'].entries()) { const [row, column] = place(first, r, c + 2); setCell(own, first.id, row, column, value, 'check'); setStyle(own, first.id, [{ row, column }], lookOfCode(code), 'check'); } });
	const files = await Promise.all(['xlsx', 'ods'].map(async (format) => {
		const out = await exportBook(fileBook(own), format, first.id), file = join(folder, `own.${format}`);
		writeFileSync(file, new Uint8Array(out.bytes));
		console.log(`own ${format}, left:`, JSON.stringify(out.left));
		return shown(file, `own-${format}`);
	}));
	const [[excel], [open]] = files.map((sheets) => Object.values(sheets).map((sheet) => sheet.split('\n')).filter((lines) => lines.length > 5));
	excel.forEach((line, r) => { if (line !== open[r]) { other++; console.log(`== ${codes[r]}\n   xlsx ${line}\n   ods  ${open[r]}`); } });
	console.log('first column:', excel.slice(0, 6).map((line) => line.split(',"')[0]).join(' | '), '//', open.slice(0, 6).map((line) => line.split(',"')[0]).join(' | '));
	console.log(open.join('\n'));
	console.log(other ? `${other} differences` : 'both files show the same');
	process.exitCode = other ? 1 : 0;
} finally { rmSync(folder, { recursive: true, force: true }); }
