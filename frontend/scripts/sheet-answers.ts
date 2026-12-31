/**
 * Lets LibreOffice work out the answer table of the spreadsheets and lists every row where it says
 * something else than the table expects of it. Needs `soffice`; run it after changing the table:
 *
 *     bun scripts/sheet-answers.ts
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as XLSX from 'xlsx';
import { literal } from '../src/lib/workspaces/sheets/formula';
import { numberText } from '../src/lib/workspaces/sheets/numbers';
import { typedNumber } from '../src/lib/workspaces/sheets/values';
import { ANSWERS, type Answer } from '../src/lib/workspaces/sheets/answerTable';

/** Functions that are younger than the file format carry a prefix in it. */
const YOUNG = /(?<![A-Z.])(IFS|SWITCH|MAXIFS|MINIFS|TEXTJOIN|CONCAT|XLOOKUP|XOR|IFNA|STDEV\.[SP]|VAR\.[SP]|RANK\.EQ|MODE\.SNGL|PERCENTILE\.INC|QUARTILE\.INC|DAYS|ISOWEEKNUM|UNICHAR|UNIQUE|SORTBY|SEQUENCE)\(/g, YOUNGEST = /(?<![A-Z.])(FILTER|SORT)\(/g;

export function work(sheets: { cells: Record<string, string>; formulas: string[]; several?: boolean }[]): (Answer | null)[][] {
	const folder = mkdtempSync(join(tmpdir(), 'sheet-answers-'));
	try {
		const book = XLSX.utils.book_new();
		sheets.forEach(({ cells, formulas, several }, index) => {
			const sheet: XLSX.WorkSheet = { '!ref': 'A1:Z' + Math.max(60, formulas.length) };
			const put = (address: string, input: string) => {
				if (input.startsWith('=')) sheet[address] = { t: 'n', f: input.slice(1).replace(YOUNG, '_xlfn.$1(').replace(YOUNGEST, '_xlfn._xlws.$1('), ...(several && address.startsWith('Z') ? { F: `${address}:${address}` } : {}) };
				else {
					// Excel makes a number of "1,200" while somebody types it.
					const kept = literal(input), value = typeof kept === 'string' && !input.startsWith("'") ? (typedNumber(kept) ?? kept) : kept;
					if (value !== null) sheet[address] = { t: typeof value === 'number' ? 'n' : typeof value === 'boolean' ? 'b' : 's', v: value };
				}
			};
			for (const [address, input] of Object.entries(cells)) put(address, input);
			formulas.forEach((formula, row) => put(`Z${row + 1}`, formula));
			XLSX.utils.book_append_sheet(book, sheet, `S${index + 1}`);
		});
		writeFileSync(join(folder, 'in.xlsx'), XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
		execFileSync('soffice', ['--headless', `-env:UserInstallation=file://${folder}/profile`, '--convert-to', 'xlsx:Calc MS Excel 2007 XML', '--outdir', join(folder, 'out'), join(folder, 'in.xlsx')], { stdio: 'ignore', timeout: 300_000 });
		const back = XLSX.read(readFileSync(join(folder, 'out', 'in.xlsx')));
		return sheets.map(({ formulas }, index) => formulas.map((_, row) => {
			const cell: XLSX.CellObject | undefined = back.Sheets[`S${index + 1}`][`Z${row + 1}`];
			if (!cell || cell.v === undefined) return null;
			return cell.t === 'e' ? (cell.w ?? '#VALUE!') : cell.t === 'n' ? Number(numberText(cell.v as number)) : (cell.v as Answer);
		}));
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	const found = work(ANSWERS.map(({ cells = {}, rows, several }) => ({ cells, several, formulas: rows.map((row) => row.formula) })));
	// These came with LibreOffice 24.8; an older one says #NAME?.
	const young = /\b(XLOOKUP|FILTER|SORT|SORTBY|UNIQUE|SEQUENCE)\(/, knows = work([{ cells: {}, formulas: ['=XLOOKUP(1,1,2)'] }])[0][0] === 2;
	let other = 0, left = 0;
	ANSWERS.forEach(({ name, rows }, group) => rows.forEach((row, i) => {
		const says = found[group][i], expected = row.libreOffice ?? row.is;
		if (!knows && young.test(row.formula)) {
			left++;
			return;
		}
		if (says === expected) return;
		other++;
		console.log(`${name}: ${row.formula}  table ${JSON.stringify(expected)}  LibreOffice ${JSON.stringify(says)}`);
	}));
	console.log(`${ANSWERS.reduce((sum, { rows }) => sum + rows.length, 0)} formulas, ${other} with another answer than the table expects of LibreOffice${left ? `, ${left} not compared: this LibreOffice is older than the function` : ''}`);
	process.exit(other ? 1 : 0);
}
