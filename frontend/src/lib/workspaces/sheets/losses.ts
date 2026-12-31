/**
 * What of an Excel file Wabi has no place for. The same list is shown twice: when a file is opened,
 * and before it is saved again. It names things only when they are really there.
 */
import { attribute, elements, looksIn, numbersOfLooks, plain, ruleIn, themeColors } from './excelLooks';
import type { CfRule } from './conditional';
import type { CellStyle } from './model';
import { functionsNamed, type Table } from './excelFormulas';
import { filledTo } from './fileReferences';
import { FORMULA_FUNCTIONS, LARGEST_MERGE, MOST_MERGES, columnIndex } from './formula';
import type { Loss } from './lossWords';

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

/** First row, first column, last row, last column. */
export type Block = [number, number, number, number];
export function blockOf(area: string): Block | null {
	const found = /^\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?$/.exec(area);
	return found && [Number(found[2]) - 1, columnIndex(found[1]), Number(found[4] ?? found[2]) - 1, columnIndex(found[3] ?? found[1])];
}
const MOST_ROWS = 10_000;
/** Merged cells a sheet here can have. No two may lie over each other, which only a broken or a hostile file has. */
export function usableMerges(list: Block[]): Block[] {
	const kept: Block[] = [];
	for (const one of list) {
		const [r0, c0, r1, c1] = one;
		if (kept.length < MOST_MERGES && r1 < MOST_ROWS && c1 < 256 && (r1 - r0 + 1) * (c1 - c0 + 1) <= LARGEST_MERGE && !kept.some((other) => other[0] <= r1 && r0 <= other[2] && other[1] <= c1 && c0 <= other[3])) kept.push(one);
	}
	return kept;
}
/** What the cells of a formula that was filled down say. The file writes it once, in the first of them. */
function filledFormulas(rows: string): Map<string, string> {
	const first = new Map<string, { row: number; column: number; formula: string }>(), found = new Map<string, string>();
	const cells = [...rows.matchAll(/<(?:\w+:)?c(\s[^>]*)>\s*<(?:\w+:)?f(\s[^>]*?)(?:\/>|>([^<]*)<)/g)].flatMap(([, cell, tag, formula]) => {
		const address = attribute(cell, 'r'), at = address && blockOf(address);
		return at && attribute(tag, 't') === 'shared' ? [{ address, row: at[0], column: at[1], number: attribute(tag, 'si') ?? '', formula: plain(formula ?? '') }] : [];
	});
	for (const one of cells) if (one.formula) first.set(one.number, one);
	for (const { address, row, column, number, formula } of cells) {
		const from = first.get(number);
		if (!formula && from) found.set(address, filledTo(from.formula, row - from.row, column - from.column));
	}
	return found;
}

/** Texts beside their own cell, by cell, where the package would undo the signs of the file twice: &lt;b> written down would come back as <b>. */
function textsReadOnce(rows: string): Map<string, string> {
	const found = new Map<string, string>();
	for (const [, tag, words] of rows.matchAll(/<(?:\w+:)?c(\s[^<>]*)>\s*(?:<(?:\w+:)?f\b[^<>]*(?:\/>|>[^<]*<\/(?:\w+:)?f>)\s*)?<(?:\w+:)?v\b[^<>]*>([^<]*)</g)) {
		if (/&amp;|_x005f_/i.test(words) && attribute(tag, 't') === 'str') found.set(attribute(tag, 'r') ?? '', plain(words).replace(/_x([0-9a-f]{4})_/gi, (_, sign) => String.fromCharCode(parseInt(sign, 16))).replaceAll('\r\n', '\n'));
	}
	return found;
}

/** A formula of the file that fills several cells and has a function Wabi doesn't know: only its results come in. */
export const fillsUnknown = (formula: string, area: string) => /:/.test(area) && new Set(area.split(':')).size > 1 && functionsNamed(formula).some((name) => !FORMULA_FUNCTIONS.has(name.replace(/^(?:_XLFN\.)?(?:_XLWS\.)?/, '')));

export interface SheetPart {
	name: string;
	xml: string;
	/** The number of the look of each cell. */
	numbers: Map<string, number>;
	rules: { area: string; rule: Pick<CfRule, 'op' | 'a' | 'b' | 'fill' | 'color' | 'bold'> }[];
	merges: Block[];
	/** Formulas the file says only once, by cell. */
	filled: Map<string, string>;
	/** Texts the package reads wrong, by cell. */
	texts: Map<string, string>;
	/** Of columns without one of their own, in pixels. */
	width?: number;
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

/** The archive inside an Office file, as the xlsx package opens it. */
export interface Zip { FullPaths: string[]; FileIndex: { content?: ArrayLike<number>; size: number }[] }
/** Where the first row starts that Wabi has no room for, whatever its number; -1 if all of them fit. */
function beyondRows(xml: string): number {
	for (const found of xml.matchAll(/<(?:\w+:)?row\s[^>]*?\br="(\d+)"/g)) if (Number(found[1]) > MOST_ROWS) return found.index;
	return -1;
}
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
	let choices = 0, links = 0, colors = 0, tiny = 0, unmerged = 0, groups = false, view = false, formats = false, widths = false, hidden = listed.some((sheet) => sheet.hidden), heights = false, panes = false, filters = false, locks = /<(?:\w+:)?workbookProtection\s/.test(book), print = false, rich = false, fonts = false, lines = false, other = false;
	for (const { name, path } of listed) {
		const all = read(path), end = all.search(/<\/(?:\w+:)?sheetData>/), rows = end < 0 ? all : all.slice(0, end), cut = beyondRows(rows), numbers = numbersOfLooks(cut < 0 ? all : all.slice(0, cut)), found: (SheetPart['rules'][number] & { priority: number })[] = [];
		const rest = all.replace(/<(?:\w+:)?sheetData[\s>][\s\S]*<\/(?:\w+:)?sheetData>/, '');
		for (const { tag, inner } of elements(rest, 'conditionalFormatting')) {
			const areas = (attribute(tag, 'sqref') ?? '').split(/\s+/).filter(Boolean);
			for (const one of elements(inner, 'cfRule')) {
				const rule = ruleIn(one.tag, one.inner), look = styles.rules[Number(attribute(one.tag, 'dxfId') ?? -1)];
				if (!rule || !look) { colors++; continue; }
				const { more, ...colored } = look;
				other ||= !!more;
				for (const area of areas) found.push({ area, rule: { ...rule, ...colored }, priority: Number(attribute(one.tag, 'priority') ?? 0) });
			}
		}
		// The first one that fits counts, wherever on the sheet it stands.
		const rules = found.sort((a, b) => a.priority - b.priority).map(({ area, rule }) => ({ area, rule }));
		const joined = [...elements(rest, 'mergeCell')].map(({ tag }) => blockOf(attribute(tag, 'ref') ?? '')).filter((one) => one !== null), merges = usableMerges(joined);
		unmerged += joined.length - merges.length;
		groups ||= /<(?:\w+:)?(?:row|col)\s[^>]*\boutlineLevel="[1-9]/.test(all);
		view ||= /<(?:\w+:)?tabColor\s/.test(rest) || [...elements(rest, 'sheetView')].some(({ tag }) => /\s(?:showGridLines|showRowColHeaders)="(?:0|false)"|\srightToLeft="(?:1|true)"/.test(tag) || !['100', '0', undefined].includes(attribute(tag, 'zoomScale')));
		rich ||= /<(?:\w+:)?is>\s*(?:<(?:\w+:)?r>[\s\S]*?)?<(?:\w+:)?r>\s*<(?:\w+:)?rPr>/.test(rows);
		const width = Number(attribute(/<(?:\w+:)?sheetFormatPr\s[^>]*>/.exec(rest)?.[0] ?? '', 'defaultColWidth')) * 7 + 5;
		widths ||= width > 0 && (width < 57 || width > 603);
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
			fonts ||= !!missing?.fonts; lines ||= !!missing?.lines; other ||= !!missing?.other; formats ||= !!missing?.formats;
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
		sheets.push({ name, xml: all, numbers, rules, merges, filled: filledFormulas(rows), texts: textsReadOnce(rows), ...(width > 0 ? { width } : {}), beyond: cut >= 0 && /<(?:\w+:)?(?:v|f|is)[\s>]/.test(rows.slice(cut)) });
	}
	const names = [...elements(book, 'definedName')].map(({ tag, inner }) => ({ name: attribute(tag, 'name') ?? '', sheet: listed[Number(attribute(tag, 'localSheetId') ?? -1)]?.name ?? null, text: plain(inner) }));
	const own = names.filter(({ name }) => !/^_xl/i.test(name)), shared = read('xl/sharedStrings.xml');
	print ||= names.some(({ name }) => /^_xlnm\.Print_/i.test(name));
	const notes = paths.filter((path) => /^xl\/(?:comments\/)?comments?\d*\.xml$/i.test(path)).reduce((sum, path) => sum + (read(path).match(/<(?:\w+:)?comment\s/g) ?? []).length, 0);
	const drawn = paths.filter((path) => /^xl\/drawings\/drawing\d*\.xml$/i.test(path)).reduce((sum, path) => sum + (read(path).match(/<(?:\w+:)?(?:pic|sp|cxnSp)[\s>]/g) ?? []).length, 0), controls = count(/^xl\/(?:ctrlProps|slicers|timelines|activeX)\/[^/]*\.xml$/i);
	const several = ([['charts', count(/^xl\/charts\/chart(?:Ex)?\d*\.xml$/i) + tiny], ['pictures', Math.max(0, drawn - controls)], ['controls', controls], ['unmerged', unmerged], ['pivots', count(/^xl\/pivotTables\/pivotTable\d*\.xml$/i)], ['notes', notes], ['choices', choices], ['links', links], ['colors', colors], ['names', own.length], ['tables', tables.size]] as const);
	const there = ([['outside', !!count(/^xl\/(?:connections\.xml$|externalLinks\/externalLink)/i)], ['fonts', fonts], ['lines', lines], ['widths', widths], ['other', other], ['rich', rich || /<(?:\w+:)?r>\s*<(?:\w+:)?rPr>/.test(shared)], ['formats', formats], ['groups', groups], ['view', view], ['heights', heights], ['hidden', hidden], ['panes', panes], ['filters', filters], ['locks', locks], ['print', print]] as const);
	return { sheets, looks: styles.looks, names: own, tables, left: [...(arrays.length ? [{ what: 'arrays' as const, count: arrays.length, where: placesNamed(arrays) }] : []), ...several.filter(([, number]) => number).map(([what, number]) => ({ what, count: number })), ...there.filter(([, yes]) => yes).map(([what]) => ({ what }))] };
}
