/** A spreadsheet the way files need it: with looks, widths, joined cells and colour rules. And the way back. */
import * as Y from 'yjs';
import { chartsOf } from './charts';
import type { CfRule } from './conditional';
import { HARMLESS } from './excelFormulas';
import type { ImportedWorkbook } from './fileAdapter';
import { columnName, parseFormula, type CellVersion, type SheetSnapshot } from './formula';
import { joinedCells, storeMerges, type Joined } from './merges';
import { addCfRule, addSheet, axes, cfRules, columnWidth, hasWidth, sheets, snapshot, type CellStyle } from './model';
import { coveredBy, placesIn } from './sharedLimits';
import { Told } from './told';

/** Rows and columns from 0, last ones included. */
interface PlacedRule { rule: CfRule; r0: number; c0: number; r1: number; c1: number }
export interface FileSheet extends SheetSnapshot {
	styles?: Record<string, CellStyle>;
	/** By column, in pixels. */
	widths?: Record<string, number>;
	merges?: Joined[];
	rules?: PlacedRule[];
	charts?: number;
}
/** `moved`: rows or columns were added, removed or put in another order since the file was opened. */
export interface FileBook { sheets: FileSheet[]; moved?: boolean }

export function fileBook(data: Y.Map<unknown>): FileBook {
	let moved = false;
	const list = snapshot(data).sheets.map((sheet): FileSheet => {
			const source = sheets(data).get(sheet.id)!, places = placesIn(source);
			moved ||= (source.get('structureEdits') as Y.Map<unknown>).size > 0;
			const rules = cfRules(source).flatMap((rule): PlacedRule[] => {
				const covers = coveredBy(places, rule), rows = sheet.rows.findIndex((row) => covers('rows', row.id)), columns = sheet.columns.findIndex((column) => covers('columns', column.id));
				if (rows < 0 || columns < 0) return [];
				return [{ rule, r0: rows, c0: columns, r1: sheet.rows.findLastIndex((row) => covers('rows', row.id)), c1: sheet.columns.findLastIndex((column) => covers('columns', column.id)) }];
			});
			return {
				...sheet, rules, merges: joinedCells(source, sheet.rows, sheet.columns, sheet.cells), charts: chartsOf(source).length,
				styles: (source.get('styles') as Y.Map<CellStyle>).toJSON(), widths: Object.fromEntries(sheet.columns.filter((column) => hasWidth(source, column.id)).map((column) => [column.id, columnWidth(source, column.id)]))
			};
		});
	return { sheets: list, moved };
}

/** Puts what a file held into a new, empty spreadsheet. */
export function writeBook(data: Y.Map<unknown>, { sheets: list }: ImportedWorkbook): void {
	data.set('schema', 1);
	data.set('sheets', new Y.Map());
	const made = list.map((sheet) => addSheet(data, sheet.name, sheet.rows, sheet.columns)), book = snapshot(data);
	list.forEach((source, index) => {
		const { id: sheetId, sheet } = made[index], rows = axes(sheet, 'rows'), columns = axes(sheet, 'columns');
		const ops = sheet.get('ops') as Y.Map<CellVersion>, styles = sheet.get('styles') as Y.Map<CellStyle>, wide = sheet.get('columns') as Y.Map<Record<string, unknown>>;
		const place = (r: number, c: number) => `${rows[r].id}|${columns[c].id}`;
		source.widths?.forEach((width, c) => { if (width && columns[c]) wide.set(columns[c].id, { ...wide.get(columns[c].id), width }); });
		for (const { r, c, input, literal, cached, style, several } of source.cells) {
			if (input.length > 8192) throw new Told('office.sheets.file_cell_long', { cell: `${source.name}, ${columnName(c)}${r + 1}`, count: 8192 });
			if (style) styles.set(place(r, c), style);
			if (input === '' && literal === undefined) continue;
			const version: CellVersion = { id: crypto.randomUUID(), cell: place(r, c), input, parents: [], ...(several ? {} : { imported: true }), ...(literal === undefined ? {} : { literal }), ...(cached === undefined ? {} : { cached }) };
			if (input.startsWith('=') && literal === undefined) {
				try { version.expression = parseFormula(input, book, sheetId, undefined, HARMLESS); }
				catch (error) { version.parseError = error instanceof Error ? error.message : '#UNSUPPORTED!'; }
			}
			ops.set(version.id, version);
		}
		const corners = ([r0, c0, r1, c1]: [number, number, number, number]) => ({ r0: rows[r0].id, c0: columns[c0].id, r1: rows[r1].id, c1: columns[c1].id });
		storeMerges(sheet, (source.merges ?? []).map(corners));
		for (const { at, rule } of source.rules ?? []) addCfRule(data, sheetId, { ...corners(at), ...rule }, 'local');
	});
}
