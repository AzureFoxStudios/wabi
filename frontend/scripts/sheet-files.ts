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
import { fileBook, writeBook } from '../src/lib/workspaces/sheets/fileSnapshot';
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
	console.log(other ? `${other} differences` : 'both files show the same');
	process.exitCode = other ? 1 : 0;
} finally { rmSync(folder, { recursive: true, force: true }); }
