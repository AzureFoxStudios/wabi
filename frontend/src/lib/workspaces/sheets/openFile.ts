/**
 * What the xlsx package passes over in an OpenDocument file: column widths, references with a $ in them and
 * what Wabi has no place for. It also takes the signs inside a text of a formula for signs of the formula, so
 * the texts are taken out before it reads or writes the file, and put back afterwards.
 */
import { attribute, elements, escaped, plain } from './excelLooks';
import type { Loss } from './lossWords';

const MARK = /\ue000(\d+)\ue001/g;
/** Texts of formulas, each with a sign in its place that no program changes. */
export class Texts {
	private list: string[] = [];
	hide(formula: string): string {
		// The name of a sheet may hold the sign a text begins with.
		return formula.replace(/'(?:[^']|'')*'|"((?:[^"]|"")*)"/g, (all, text?: string) => (text === undefined ? all : `"\ue000${this.list.push(text) - 1}\ue001"`));
	}
	show(formula: string): string {
		return formula.replace(MARK, (all, at) => this.list[Number(at)] ?? all);
	}
	/** All the formulas of a file, before it is read. */
	hideIn(xml: string): string {
		return xml.replace(/(\stable:formula=)(?:"([^"]*)"|'([^']*)')/g, (_, name, double, single) => `${name}"${escaped(this.hide(plain(double ?? single)))}"`);
	}
	/** After it was written. */
	showIn(xml: string): string {
		return xml.replace(MARK, (all, at) => (this.list[Number(at)] === undefined ? all : escaped(this.list[Number(at)])));
	}
}
const SHEET = String.raw`(?:\$?('(?:[^']|'')+'|[^\]\[.:'$]+))?`, PLACE = String.raw`(\$?[A-Z]{1,3}\$?\d+|\$?[A-Z]{1,3}|\$?\d+)`;
/** [.C$7] and [Costs.$A$1:.B$9] as every other file writes them. The package does it only without a $. */
export function plainReferences(formula: string): string {
	return formula.replace(new RegExp(String.raw`\[${SHEET}\.${PLACE}(?::${SHEET}\.${PLACE})?\]`, 'g'), (all, sheet: string | undefined, from: string, other: string | undefined, to: string | undefined) => {
		if (other && other !== sheet) return all;
		// LibreOffice writes A:A down to its last row.
		const whole = to && /^(\$?[A-Z]+)\$?1:(\$?[A-Z]+)\$?1048576$/.exec(`${from}:${to}`), place = whole ? `${whole[1]}:${whole[2]}` : to ? `${from}:${to}` : from;
		return `${sheet ? `${sheet.startsWith("'") ? sheet : `'${sheet}'`}!` : ''}${place}`;
	});
}
const INCH: Record<string, number> = { in: 96, cm: 96 / 2.54, mm: 96 / 25.4, pt: 96 / 72, pc: 16, px: 1 };
const count = (xml: string, tag: string) => (xml.match(new RegExp(`<${tag}[\\s/>]`, 'g')) ?? []).length;
/** `widths`: by the name of the sheet, in pixels. */
export function openParts(xml: string): { widths: Map<string, (number | undefined)[]>; left: Loss[] } {
	const sizes = new Map<string, number>(), widths = new Map<string, (number | undefined)[]>();
	let looks = false, narrow = false;
	for (const { tag, inner } of elements(xml, 'style')) {
		const family = attribute(tag, 'style:family');
		if (family === 'table-column') {
			const [, size, unit] = /style:column-width="([\d.]+)(\w+)"/.exec(inner) ?? [];
			if (INCH[unit]) sizes.set(attribute(tag, 'style:name') ?? '', Math.round(Number(size) * INCH[unit]));
		} else if (family === 'table-cell') looks ||= /fo:background-color="#(?!ffffff)|fo:font-weight="(?:bold|[6-9]00)"|fo:font-style="italic"|fo:border[\w-]*="(?!none)|fo:color="#(?!000000)|fo:text-align="(?!start)|fo:wrap-option="wrap"/i.test(inner);
	}
	for (const { tag, inner } of elements(xml, 'table')) {
		const list: (number | undefined)[] = [];
		for (const { tag: column } of elements(inner, 'table-column')) {
			const size = sizes.get(attribute(column, 'table:style-name') ?? ''), several = Number(attribute(column, 'table:number-columns-repeated') ?? 1);
			for (let i = 0; i < several && list.length < 256; i++) list.push(size);
			// The empty rest of a sheet has the width of its last column.
			if (several < 200 && size !== undefined && (size < 57 || size > 603)) narrow = true;
		}
		widths.set(attribute(tag, 'table:name') ?? '', list);
	}
	const charts = count(xml, 'draw:object'), found: [Loss['what'], number][] = [['charts', charts], ['pictures', Math.max(0, count(xml, 'draw:image') - charts)], ['notes', count(xml, 'office:annotation')], ['choices', count(xml, 'table:content-validation')], ['links', count(xml, 'text:a')], ['colors', count(xml, 'calcext:conditional-format')]];
	return {
		widths, left: [
			...found.filter(([, number]) => number).map(([what, number]) => ({ what, count: number })), ...(looks ? [{ what: 'looks' as const }] : []), ...(narrow ? [{ what: 'widths' as const }] : []),
			...(/table:visibility="(?:collapse|filter)"/.test(xml) ? [{ what: 'hidden' as const }] : []), ...(/table:display-filter-buttons="true"/.test(xml) ? [{ what: 'filters' as const }] : []), ...(/table:protected="true"/.test(xml) ? [{ what: 'locks' as const }] : [])
		]
	};
}
