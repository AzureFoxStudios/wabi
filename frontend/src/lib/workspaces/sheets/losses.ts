/**
 * What of an Excel file Wabi has no place for. The same list is shown twice: when a file is opened,
 * and before it is saved again. It names things only when they are really there.
 */
import { attribute, elements, looksIn, numbersOfLooks, plain, ruleIn, themeColors } from './excelLooks';
import type { CfRule } from './conditional';
import type { CellStyle } from './model';
import { functionsNamed, type Table } from './excelFormulas';
import { FORMULA_FUNCTIONS } from './formula';

/** One thing that stays behind: how often, or where. */
export interface Loss { what: keyof typeof LOSSES; count?: number; where?: string }
export const LOSSES = {
	charts: 'office.sheets.loss_charts', pictures: 'office.sheets.loss_pictures', pivots: 'office.sheets.loss_pivots', notes: 'office.sheets.loss_notes', choices: 'office.sheets.loss_choices',
	links: 'office.sheets.loss_links', outside: 'office.sheets.loss_outside', results: 'office.sheets.loss_results', texts: 'office.sheets.loss_texts', ranges: 'office.sheets.loss_ranges', colors: 'office.sheets.loss_colors',
	arrays: 'office.sheets.loss_arrays', elsewhere: 'office.sheets.loss_elsewhere', apart: 'office.sheets.loss_apart', widths: 'office.sheets.loss_widths',
	names: 'office.sheets.loss_names', tables: 'office.sheets.loss_tables', fonts: 'office.sheets.loss_fonts', lines: 'office.sheets.loss_lines', other: 'office.sheets.loss_other', rich: 'office.sheets.loss_rich',
	heights: 'office.sheets.loss_heights', hidden: 'office.sheets.loss_hidden', panes: 'office.sheets.loss_panes', filters: 'office.sheets.loss_filters', locks: 'office.sheets.loss_locks', print: 'office.sheets.loss_print',
	otherSheets: 'office.sheets.loss_other_sheets', formulas: 'office.sheets.loss_formulas', looks: 'office.sheets.loss_looks', merges: 'office.sheets.loss_merges', rules: 'office.sheets.loss_rules', ownCharts: 'office.sheets.loss_own_charts', comments: 'office.sheets.loss_comments', protections: 'office.sheets.loss_protections', sheetNames: 'office.sheets.loss_sheet_names'
} as const;
/** "Budget!C4, Budget!C5 and more": the first few places are enough to find them. */
export const placesNamed = (places: string[], most = 6) => places.slice(0, most).join(', ') + (places.length > most ? ' …' : '');

/**
 * Whether somebody chose how a sheet is printed. LibreOffice writes a page setup into every file, with the name
 * of the sheet above and "Page 1" below; that is nobody's choice.
 */
function setUpToPrint(xml: string): boolean {
	const part = (name: string) => new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>`).exec(xml)?.[0] ?? '';
	const setup = part('pageSetup'), on = (value: string | null | undefined) => value === '1' || value === 'true';
	if (attribute(setup, 'orientation') === 'landscape' || !['100', '0', null, undefined].includes(attribute(setup, 'scale')) || on(attribute(part('pageSetUpPr'), 'fitToPage')) || part('brk')) return true;
	return ['Header', 'Footer'].some((place) => ['odd', 'even', 'first'].some((which) => {
		const said = (new RegExp(`<(?:\\w+:)?${which}${place}>([\\s\\S]*?)<`).exec(xml)?.[1] ?? '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&(?:[LCR]|"[^"]*"|\d+)/g, '').trim();
		return !!said && !(place === 'Header' ? /^&A$/ : /^[\p{L} ]*&P$/u).test(said);
	}));
}

/** A formula of the file that fills several cells and has a function Wabi doesn't know: only its results come in. */
export const fillsUnknown = (formula: string, area: string) => /:/.test(area) && new Set(area.split(':')).size > 1 && functionsNamed(formula).some((name) => !FORMULA_FUNCTIONS.has(name.replace(/^(?:_XLFN\.)?(?:_XLWS\.)?/, '')));

export interface SheetPart {
	name: string;
	xml: string;
	/** The number of the look of each cell. */
	numbers: Map<string, number>;
	rules: { area: string; rule: Pick<CfRule, 'op' | 'a' | 'b' | 'fill' | 'color' | 'bold'> }[];
	/** The last row with something in it, when the file goes on past what Wabi reads. */
	beyond: boolean;
}
export interface FileParts {
	sheets: SheetPart[];
	looks: CellStyle[];
	names: { name: string; sheet: string | null; text: string }[];
	tables: Map<string, Table>;
	left: Loss[];
}
const MOST_ROWS = 10_000;

/** The archive inside an Office file, as the xlsx package opens it. */
export interface Zip { FullPaths: string[]; FileIndex: { content?: ArrayLike<number>; size: number }[] }
/** Reads what the xlsx package passes over. */
export function partsOf(zip: Zip): FileParts {
	const root = zip.FullPaths[0], paths = zip.FullPaths.map((path) => path.slice(root.length));
	const read = (path: string) => {
		const at = paths.findIndex((one) => one.toLowerCase() === path.toLowerCase()), content = at < 0 ? undefined : zip.FileIndex[at].content;
		return content ? new TextDecoder().decode(content instanceof Uint8Array ? content : Uint8Array.from(content)) : '';
	};
	const count = (pattern: RegExp) => paths.filter((path) => pattern.test(path)).length;
	const linked = (path: string) => {
		const cut = path.lastIndexOf('/'), folder = path.slice(0, cut), found = new Map<string, string>();
		for (const { tag } of elements(read(`${folder}/_rels${path.slice(cut)}.rels`), 'Relationship')) {
			const target = attribute(tag, 'Target') ?? '', parts = (target.startsWith('/') ? target.slice(1) : `${folder}/${target}`).split('/'), clean: string[] = [];
			for (const part of parts) if (part === '..') clean.pop(); else if (part !== '.') clean.push(part);
			if (attribute(tag, 'TargetMode') !== 'External') found.set(attribute(tag, 'Id') ?? '', clean.join('/'));
		}
		return found;
	};
	const book = read('xl/workbook.xml'), targets = linked('xl/workbook.xml'), styles = looksIn(read('xl/styles.xml'), themeColors(read('xl/theme/theme1.xml')));
	const tables = new Map<string, Table>(), sheets: SheetPart[] = [], listed = [...elements(book, 'sheet')].map(({ tag }) => ({ name: attribute(tag, 'name') ?? '', hidden: /hidden/i.test(attribute(tag, 'state') ?? ''), path: targets.get(attribute(tag, 'r:id') ?? attribute(tag, '\\w+:id') ?? '') ?? '' }));
	const arrays: string[] = [];
	let choices = 0, links = 0, colors = 0, tiny = 0, widths = false, hidden = listed.some((sheet) => sheet.hidden), heights = false, panes = false, filters = false, locks = /<(?:\w+:)?workbookProtection\s/.test(book), print = false, fonts = false, lines = false, other = false;
	for (const { name, path } of listed) {
		const all = read(path), cut = all.search(new RegExp(`<(?:\\w+:)?row\\s[^>]*?\\br="${MOST_ROWS + 1}"`)), numbers = numbersOfLooks(cut < 0 ? all : all.slice(0, cut)), rules: SheetPart['rules'] = [];
		const rows = all.slice(0, all.indexOf('</sheetData>') + 1 || undefined), rest = all.replace(/<(?:\w+:)?sheetData[\s>][\s\S]*<\/(?:\w+:)?sheetData>/, '');
		for (const { tag, inner } of elements(rest, 'conditionalFormatting')) {
			const areas = (attribute(tag, 'sqref') ?? '').split(/\s+/).filter(Boolean);
			for (const one of [...elements(inner, 'cfRule')].sort((a, b) => Number(attribute(a.tag, 'priority') ?? 0) - Number(attribute(b.tag, 'priority') ?? 0))) {
				const rule = ruleIn(one.tag, one.inner), look = styles.rules[Number(attribute(one.tag, 'dxfId') ?? -1)];
				if (rule && look) for (const area of areas) rules.push({ area, rule: { ...rule, ...look } });
				else colors++;
			}
		}
		colors += [...elements(rest, 'cfRule')].filter(({ tag }) => attribute(tag, 'id')).length; // Newer rules, kept in a part of their own.
		choices += (rest.match(/<(?:\w+:)?dataValidation\s/g) ?? []).length;
		links += (rest.match(/<(?:\w+:)?hyperlink\s/g) ?? []).length;
		hidden ||= /<(?:\w+:)?(?:row|col)\s[^>]*\bhidden="(?:1|true)"/.test(all);
		tiny += (rest.match(/<(?:\w+:)?sparklineGroup\s/g) ?? []).length;
		// A column here is between 60 and 600 pixels wide.
		for (const { tag } of elements(rest, 'col')) { const wide = Number(attribute(tag, 'width')) * 7 + 5; widths ||= !!attribute(tag, 'customWidth') && !attribute(tag, 'hidden') && (wide < 57 || wide > 603); }
		for (const [, tag, formula] of rows.matchAll(/(<(?:\w+:)?f\s[^>]*\bt="array"[^>]*>)([^<]*)</g)) { const area = attribute(tag, 'ref') ?? ''; if (fillsUnknown(plain(formula), area)) arrays.push(`${listed.length > 1 ? `${name}!` : ''}${area}`); }
		heights ||= /<(?:\w+:)?row\s[^>]*\bcustomHeight="(?:1|true)"/.test(rows);
		panes ||= /<(?:\w+:)?pane\s/.test(rest);
		filters ||= /<(?:\w+:)?autoFilter\b/.test(rest);
		locks ||= /<(?:\w+:)?sheetProtection\s/.test(rest);
		print ||= setUpToPrint(rest);
		for (const at of new Set(numbers.values())) {
			const missing = styles.missing[at];
			fonts ||= !!missing?.fonts; lines ||= !!missing?.lines; other ||= !!missing?.other;
		}
		for (const target of linked(path).values()) {
			const table = /\/tables\/[^/]+\.xml$/i.test(target) ? elements(read(target), 'table')[Symbol.iterator]().next().value : undefined;
			const place = table && /^([A-Z]{1,3})(\d+)(?::[A-Z]{1,3}(\d+))?$/.exec(attribute(table.tag, 'ref') ?? '');
			if (!table || !place) continue;
			const left = [...place[1]].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1, heads = Number(attribute(table.tag, 'headerRowCount') ?? 1), totals = Number(attribute(table.tag, 'totalsRowCount') ?? 0);
			tables.set((attribute(table.tag, 'displayName') ?? attribute(table.tag, 'name') ?? '').toUpperCase(), {
				sheet: name, top: Number(place[2]) - 1, bottom: Number(place[3] ?? place[2]) - 1, left, heads, totals,
				columns: [...elements(table.inner, 'tableColumn')].map(({ tag }) => (attribute(tag, 'name') ?? '').replace(/_x000a_/gi, '\n'))
			});
		}
		sheets.push({ name, xml: all, numbers, rules, beyond: cut >= 0 && /<(?:\w+:)?(?:v|f|is)[\s>]/.test(all.slice(cut)) });
	}
	const names = [...elements(book, 'definedName')].map(({ tag, inner }) => ({ name: attribute(tag, 'name') ?? '', sheet: listed[Number(attribute(tag, 'localSheetId') ?? -1)]?.name ?? null, text: plain(inner) }));
	const own = names.filter(({ name }) => !/^_xl/i.test(name)), shared = read('xl/sharedStrings.xml');
	print ||= names.some(({ name }) => /^_xlnm\.Print_/i.test(name));
	const notes = paths.filter((path) => /^xl\/comments[^/]*\.xml$/i.test(path)).reduce((sum, path) => sum + (read(path).match(/<(?:\w+:)?comment\s/g) ?? []).length, 0);
	const drawn = paths.filter((path) => /^xl\/drawings\/drawing\d*\.xml$/i.test(path)).reduce((sum, path) => sum + (read(path).match(/<xdr:(?:pic|sp)[\s>]/g) ?? []).length, 0);
	const several = ([['charts', count(/^xl\/charts\/chart(?:Ex)?\d*\.xml$/i) + tiny], ['pictures', drawn], ['pivots', count(/^xl\/pivotTables\/pivotTable\d*\.xml$/i)], ['notes', notes], ['choices', choices], ['links', links], ['colors', colors], ['names', own.length], ['tables', tables.size]] as const);
	const there = ([['outside', !!count(/^xl\/(?:connections\.xml$|externalLinks\/externalLink)/i)], ['fonts', fonts], ['lines', lines], ['widths', widths], ['other', other], ['rich', /<(?:\w+:)?r>\s*<(?:\w+:)?rPr>/.test(shared)], ['heights', heights], ['hidden', hidden], ['panes', panes], ['filters', filters], ['locks', locks], ['print', print]] as const);
	return { sheets, looks: styles.looks, names: own, tables, left: [...(arrays.length ? [{ what: 'arrays' as const, count: arrays.length, where: placesNamed(arrays) }] : []), ...several.filter(([, number]) => number).map(([what, number]) => ({ what, count: number })), ...there.filter(([, yes]) => yes).map(([what]) => ({ what }))] };
}
