/**
 * What the xlsx package doesn't do for OpenDocument files: column widths, references to other sheets or with a $
 * in them, money, days and every other number format, and naming what Wabi has no place for. Its own reading and
 * writing of formulas changes texts and names too, so it only gets a mark for each formula and each format.
 */
import { LANGUAGES } from './excelCodes';
import { attribute, elements, escaped, plain } from './excelLooks';
import { fromOpenFormula, openFormula } from './fileReferences';
import type { Loss } from './lossWords';

/** Formulas and number formats of one file, each with a mark in its place that the package leaves alone. */
export class Marks {
	private formulas: string[] = [];
	private formats: string[] = [];
	private known = new Map<string, string | null>();
	/** All the formulas of a file, before it is read. A sign of money keeps its country: $ is said in many. */
	hideIn(xml: string): string {
		return xml.replace(/(\stable:formula=)(?:"([^"]*)"|'([^']*)')/g, (_, name, double, single) => `${name}"of:=${this.formula(fromOpenFormula(plain(double ?? single)))}"`)
			.replace(/(<number:currency-symbol\s[^>]*>)([^<]+)(?=<)/g, (all, tag: string, sign: string) => { const country = attribute(tag, 'number:country'); return country && /^[A-Z]{2}$/.test(country) && !/[\]"-]/.test(sign) ? `${tag}[$${sign}-${attribute(tag, 'number:language') ?? 'en'}-${country}]` : all; })
			// The package reads _x0041_ as the letter A, as Excel would. Here it is what somebody wrote. Only a sign below the blank it writes that way itself, and the words of a number format it takes as they are.
			.replace(/(<number:[^<>]*)?>[^<]+/g, (words, format) => (format ? words : words.replace(/_x00[01][0-9a-f]_|_(x)(?=[0-9a-f]{4}_)/gi, (code, x) => (x ? `_x005F_${x}` : code))));
	}
	private formula(text: string): string { return `\ue000${this.formulas.push(text) - 1}\ue001`; }
	/** The formula or the format that was hidden. */
	show(text: string): string { return this.formulas[Number(/^\ue000(\d+)\ue001$/.exec(text)?.[1] ?? -1)] ?? text; }
	hide(formula: string): string { return this.formula(openFormula(formula)); }
	/** The mark for a number format, or null for one an OpenDocument file can't say. */
	format(code: string): string | null {
		let mark = this.known.get(code);
		if (mark === undefined) this.known.set(code, mark = openStyle(code, '') === null ? null : `0"\ue002${this.formats.push(code) - 1}\ue001"`);
		return mark;
	}
	/** After it was written. In a text of the file a quote is never bare, so nobody can write a mark into a cell. */
	showIn(xml: string): string {
		return xml.replace(/ table:formula="of:=\ue000(\d+)\ue001"/g, (all, at) => (this.formulas[Number(at)] === undefined ? all : ` table:formula="of:=${escaped(this.formulas[Number(at)])}"`))
			.replace(/<number:number-style style:name="(N\d+)">(?:(?!<\/number:number-style>)[^\ue002])*\ue002(\d+)\ue001[^\n]*?<\/number:number-style>/g, (all, name: string, at) => openStyle(this.formats[Number(at)] ?? 'General', name) ?? all);
	}
}
/** `"[$$-en-CA]"#,##0`, as hideIn leaves it, is `[$$-1009]#,##0` in Excel's words. */
export const withCountry = (code: unknown) => (typeof code === 'string' ? code.replace(/"\[\$([^\]"]*)-([a-z]+-[A-Z]{2})\]"/g, (_, sign: string, language: string) => {
	const number = Object.keys(LANGUAGES).find((one) => LANGUAGES[one] === language);
	return `[$${sign}${number ? `-${number.toUpperCase()}` : ''}]`;
}) : code);

const PAINT: Record<string, string> = { black: '#000000', red: '#ff0000', green: '#00ff00', blue: '#0000ff', yellow: '#ffff00', magenta: '#ff00ff', cyan: '#00ffff', white: '#ffffff' };
/** Everything a number code is made of: money (1, 2), other brackets (3), texts (4, 5), room (6), filling (7), AM/PM (8), General (9), days and times (10), fractions (11, 12), numbers (13), the rest (14). */
const CODE = /\[\$([^\]-]*)(?:-([^\]]*))?\]|\[([^\]]*)\]|"([^"]*)"|\\(.)|_(.)|\*(.)|(AM\/PM|A\/P)|(General)|(y+|m+|d+|h+|s+(?:\.0+)?)|(?:[#0]? ?)([?#0]+)\/([?#0]+|[1-9]\d*)|([#0?.][#0?,.]*(?:E[+-]?0+)?)|([\s\S])/giu;
type Section = { kind: 'number' | 'currency' | 'percentage' | 'date' | 'time'; inside: string; attributes: string };
function sectionsOf(code: string): string[] {
	const found = [''];
	for (const [part] of code.matchAll(/\[[^\]]*\]|"[^"]*"|[\\_*][\s\S]|[\s\S]/g)) if (part === ';') found.push(''); else found[found.length - 1] += part;
	return found;
}
function sectionOf(section: string): Section | null {
	const parts = [...section.matchAll(CODE)], times = parts.map((part) => (part[10] ?? (part[3] && /^(?:h+|m+|s+)$/i.test(part[3]) ? part[3] : ''))[0]?.toLowerCase() ?? '');
	const text = (words: string) => `<number:text>${escaped(words)}</number:text>`, long = (word: string) => ` number:style="${word.length % 2 ? 'short' : 'long'}"`;
	let kind: Section['kind'] = 'number', paint = '', inside = '', attributes = '', numbers = 0;
	const at = (i: number, step: number) => { for (let j = i + step; j >= 0 && j < parts.length; j += step) if (times[j]) return times[j]; return ''; };
	for (const [i, part] of parts.entries()) {
		const [all, sign, country, bracket, quoted, single, room, fill, noon, general, moment, over, under, number, rest] = part;
		if (sign !== undefined) {
			if (!sign.trim()) { if (sign) inside += text(sign); continue; }
			const [language, land] = (LANGUAGES[(country ?? '').toLowerCase().replace(/^0+/, '').slice(-4)] ?? country ?? '').split('-');
			if (kind === 'number') kind = 'currency';
			inside += `<number:currency-symbol${land && /^[a-z]{2,3}$/.test(language) && /^[A-Z]{2}$/.test(land) ? ` number:language="${language}" number:country="${land}"` : ''}>${escaped(sign)}</number:currency-symbol>`;
		} else if (quoted !== undefined || single || room) { if (quoted !== '') inside += text(quoted ?? single ?? ' '); }
		else if (fill) inside += `<number:fill-character>${escaped(fill)}</number:fill-character>`;
		else if (noon) { inside += '<number:am-pm/>'; }
		else if (general) { numbers++; inside += '<number:number number:min-integer-digits="1"/>'; }
		else if (times[i]) {
			const word = (moment ?? bracket).toLowerCase(), letter = word[0], minutes = letter === 'm' && word.length < 3 && (!!bracket || at(i, -1) === 'h' || at(i, 1) === 's');
			if (bracket) attributes = ' number:truncate-on-overflow="false"';
			if (letter === 'y' || letter === 'd' || (letter === 'm' && !minutes)) kind = 'date'; else if (kind !== 'date') kind = 'time';
			if (letter === 'y') inside += `<number:year number:style="${word.length > 2 ? 'long' : 'short'}"/>`;
			else if (letter === 'd') inside += word.length > 2 ? `<number:day-of-week number:style="${word.length > 3 ? 'long' : 'short'}"/>` : `<number:day${long(word)}/>`;
			else if (minutes) inside += `<number:minutes${long(word)}/>`;
			else if (letter === 'm') inside += `<number:month${word.length > 2 ? ` number:textual="true" number:style="${word.length === 4 ? 'long' : 'short'}"` : long(word)}/>`;
			else if (letter === 'h') inside += `<number:hours${long(word)}/>`;
			else { const [whole, split] = word.split('.'); inside += `<number:seconds${long(whole)}${split ? ` number:decimal-places="${split.length}"` : ''}/>`; }
		} else if (bracket !== undefined) {
			// [>100] and [Color12] have no other name there.
			if (!PAINT[bracket.toLowerCase()]) return null;
			paint = `<style:text-properties fo:color="${PAINT[bracket.toLowerCase()]}"/>`;
		} else if (over) {
			numbers++;
			inside += `<number:fraction${/^[#0]/.test(all) && all.length > over.length + under.length + 1 ? ' number:min-integer-digits="0"' : ''} number:min-numerator-digits="${over.length}" ${/^[1-9]/.test(under) ? `number:denominator-value="${under}"` : `number:min-denominator-digits="${under.length}"`}/>`;
		} else if (number) {
			const [, whole, commas, split = '', power] = /^([#0?,]*?)(,*)(?:\.([#0?]*))?(?:E([+-]?0+))?$/i.exec(number.replace(/,+$/, '')) ?? [], thousands = /,+$/.exec(number)?.[0].length ?? 0;
			if (whole === undefined || commas) return null;
			numbers++;
			inside += `<number:${power ? 'scientific-' : ''}number number:min-integer-digits="${whole.replace(/[^0]/g, '').length}" number:decimal-places="${split.length}" number:min-decimal-places="${split.replace(/[^0]/g, '').length}"${whole.includes(',') ? ' number:grouping="true"' : ''}`
				+ `${thousands ? ` number:display-factor="${1000 ** thousands}"` : ''}${power ? ` number:min-exponent-digits="${power.replace(/\D/g, '').length}"${power.startsWith('+') ? ' number:forced-exponent-sign="true"' : ''}` : ''}/>`;
		} else if (rest === '%') { kind = 'percentage'; inside += text('%'); }
		else if (/[$€£¥฿₹₩₫₱₽₺₴₪]/u.test(rest)) { if (kind === 'number') kind = 'currency'; inside += `<number:currency-symbol>${rest}</number:currency-symbol>`; }
		else if (/\p{L}|@/u.test(rest)) return null;
		else inside += text(rest);
	}
	// Digits in two places, as in a telephone number, and digits next to a day.
	if (numbers > 1 || (numbers && ['date', 'time'].includes(kind))) return null;
	return { kind, attributes, inside: paint + (inside.replace(/<\/number:text><number:text>(?!%)/g, '') || text('')) };
}
/** A number format as an OpenDocument file says it, or null if it has no words for this one. */
export function openStyle(code: string, name: string): string | null {
	if (code.trim() === '@') return `<number:text-style style:name="${name}"><number:text-content/></number:text-style>`;
	const said = sectionsOf(code);
	// What stands last with an @, or fourth, is for texts, which stay as they are.
	if (said.length > 4) return null;
	if (said.length === 4 || (said.length > 1 && /@/.test(said.at(-1)!.replace(/"[^"]*"|\\./g, '')))) said.pop();
	const parts = said.map(sectionOf), write = ({ kind, inside, attributes }: Section, own: string, more = '', volatile = '') => `<number:${kind}-style style:name="${own}"${volatile}${attributes}>${inside}${more}</number:${kind}-style>`;
	if (parts.some((part) => !part)) return null;
	const [above, below, zero] = parts as Section[], aside = ' style:volatile="true"', when = (condition: string, at: number) => `<style:map style:condition="value()${escaped(condition)}" style:apply-style-name="${name}P${at}"/>`;
	if (!below) return write(above, name);
	if (!zero) return write(above, `${name}P0`, '', aside) + write(below, name, when('>=0', 0));
	return write(above, `${name}P0`, '', aside) + write(below, `${name}P1`, '', aside) + write(zero, name, when('>0', 0) + when('<0', 1));
}
const INCH: Record<string, number> = { in: 96, cm: 96 / 2.54, mm: 96 / 25.4, pt: 96 / 72, pc: 16, px: 1 };
const count = (xml: string, tag: string) => (xml.match(new RegExp(`<${tag}[\\s/>]`, 'g')) ?? []).length;
/** `widths`: by the name of the sheet, in pixels. `settings`: how the file was last looked at. */
export function openParts(xml: string, settings = ''): { widths: Map<string, (number | undefined)[]>; left: Loss[] } {
	const sizes = new Map<string, number>(), widths = new Map<string, (number | undefined)[]>();
	let looks = false, narrow = false, fonts = false, heights = false;
	for (const { tag, inner } of elements(xml, 'style')) {
		const family = attribute(tag, 'style:family');
		if (family === 'table-column') {
			const [, size, unit] = /style:column-width="([\d.]+)(\w+)"/.exec(inner) ?? [];
			if (INCH[unit]) sizes.set(attribute(tag, 'style:name') ?? '', Math.round(Number(size) * INCH[unit]));
		} else if (family === 'table-row') heights ||= /style:use-optimal-row-height="false"/.test(inner);
		else if (family === 'table-cell') {
			fonts ||= /\s(?:style:font-name|fo:font-family|fo:font-size)="/.test(inner);
			looks ||= /fo:background-color="#(?!ffffff)|fo:font-weight="(?:bold|[6-9]00)"|fo:font-style="italic"|fo:border[\w-]*="(?!none)|fo:color="#(?!000000)|fo:text-align="(?!start)|fo:wrap-option="wrap"/i.test(inner);
		}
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
	const charts = count(xml, 'draw:object'), found: [Loss['what'], number][] = [['charts', charts], ['pictures', Math.max(0, count(xml, 'draw:image') - charts)], ['notes', count(xml, 'office:annotation')], ['choices', count(xml, 'table:content-validation')], ['links', count(xml, 'text:a')], ['colors', count(xml, 'calcext:conditional-format')],
		['pivots', count(xml, 'table:data-pilot-table')], ['names', [...xml.matchAll(/<table:named-(?:range|expression)\s[^>]*?table:name="([^"]*)"/g)].filter(([, name]) => !/^_xl/i.test(name)).length]];
	const set = (name: string, value: string) => new RegExp(`config:name="${name}"[^>]*>${value}<`).test(settings);
	return {
		widths, left: [
			...found.filter(([, number]) => number).map(([what, number]) => ({ what, count: number })), ...(looks ? [{ what: 'looks' as const }] : []), ...(narrow ? [{ what: 'widths' as const }] : []),
			...(/table:visibility="(?:collapse|filter)"/.test(xml) ? [{ what: 'hidden' as const }] : []), ...(/table:display-filter-buttons="true"/.test(xml) ? [{ what: 'filters' as const }] : []), ...(/table:protected="true"/.test(xml) ? [{ what: 'locks' as const }] : []),
			...([['fonts', fonts], ['heights', heights], ['groups', /<table:table-(?:row|column)-group[\s>]/.test(xml)], ['panes', set('(?:Horizontal|Vertical)SplitMode', '2')], ['view', /\stable(?:ooo)?:tab-color="/.test(xml) || set('ShowGrid', 'false')],
				['print', /\stable:print-ranges="|<table:table-header-(?:rows|columns)[\s>]|fo:break-before="page"/.test(xml)]] as const).filter(([, yes]) => yes).map(([what]) => ({ what }))
		]
	};
}
