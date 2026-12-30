/**
 * How cells look, between an Excel file and Wabi. The xlsx package reads values, formulas and number
 * codes, but of the looks only the fill, and it writes none. So the style part of the file is read here
 * and written here; nothing else of the file is touched.
 */
import type { CfRule } from './conditional';
import { canKeep, codeOf } from './excelCodes';
import type { CellStyle } from './model';

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export const plain = (text: string) => text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex, number, name) => (hex || number ? String.fromCodePoint(Math.min(0x10ffff, parseInt(hex ?? number, hex ? 16 : 10))) : NAMED[name] ?? all));
export const escaped = (text: string) => text.replace(/[&<>"]/g, (sign) => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot' }[sign]};`).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '');
/** One attribute of an opening tag. */
export function attribute(tag: string, name: string): string | undefined {
	const found = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
	return found ? plain(found[1] ?? found[2]) : undefined;
}
/** Every `<name …>…</name>` or `<name …/>` in a piece of a file, whatever prefix the file gives its tags. */
export function* elements(xml: string, name: string): Iterable<{ tag: string; inner: string }> {
	const opening = new RegExp(`<((?:\\w+:)?${name})(?=[\\s/>])[^>]*>`, 'g');
	for (let found = opening.exec(xml); found; found = opening.exec(xml)) {
		const tag = found[0];
		if (tag.endsWith('/>')) {
			yield { tag, inner: '' };
			continue;
		}
		const end = xml.indexOf(`</${found[1]}>`, opening.lastIndex);
		if (end < 0) return;
		yield { tag, inner: xml.slice(opening.lastIndex, end) };
		opening.lastIndex = end;
	}
}
const first = (xml: string, name: string) => elements(xml, name)[Symbol.iterator]().next().value as { tag: string; inner: string } | undefined;
const on = (xml: string, name: string) => {
	const found = first(xml, name);
	return !!found && !['0', 'false', 'none'].includes(attribute(found.tag, 'val') ?? '1');
};

/* ---- In ---- */

/** Excel's old numbered colours, 8 to 63. 0 to 7 are the same as 8 to 15. */
const INDEXED = ('000000ffffffff000000ff000000ffffff00ff00ff00ffff800000008000000080808000800080008080c0c0c0808080' + '9999ff993366ffffccccffff660066ff80800066ccccccff000080ff00ffffff0000ffff800080800000008080' + '0000ff'
	+ '00ccffccffffccffccffff9999ccffff99cccc99ffffcc993366ff33cccc99cc00ffcc00ff9900ff6600666699969696003366339966003300333300993300993366333399333333').match(/.{6}/g)!;
/** The colours of the theme, in the order a file counts them: light and dark change places. */
export function themeColors(theme: string): string[] {
	const scheme = first(theme, 'clrScheme')?.inner ?? '';
	return ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'].map((name, i) => {
		const inner = first(scheme, name)?.inner ?? '', own = first(inner, 'srgbClr'), system = first(inner, 'sysClr');
		return ((own && attribute(own.tag, 'val')) ?? (system && attribute(system.tag, 'lastClr')) ?? (i % 2 ? '000000' : 'ffffff')).toLowerCase();
	});
}
function tinted(hex: string, tint: number): string {
	if (!tint) return hex;
	const [r, g, b] = [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255), high = Math.max(r, g, b), low = Math.min(r, g, b), light = (high + low) / 2, span = high - low;
	const hue = !span ? 0 : high === r ? ((g - b) / span + 6) % 6 : high === g ? (b - r) / span + 2 : (r - g) / span + 4, full = !span ? 0 : span / (1 - Math.abs(2 * light - 1));
	const to = tint < 0 ? light * (1 + tint) : light * (1 - tint) + tint, c = (1 - Math.abs(2 * to - 1)) * full, x = c * (1 - Math.abs((hue % 2) - 1)), m = to - c / 2;
	const turned = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][Math.floor(hue) % 6];
	return turned.map((part) => Math.round(Math.max(0, Math.min(1, part + m)) * 255).toString(16).padStart(2, '0')).join('');
}
/** The colour a tag names, or nothing for "automatic". */
function colorOf(tag: string | undefined, theme: string[]): string | undefined {
	if (!tag) return undefined;
	const rgb = attribute(tag, 'rgb'), index = attribute(tag, 'indexed'), number = attribute(tag, 'theme');
	let hex = rgb && /^(?:[0-9a-f]{2})?[0-9a-f]{6}$/i.test(rgb) ? rgb.slice(-6).toLowerCase() : index !== undefined ? INDEXED[Number(index) < 8 ? Number(index) : Number(index) - 8] : number !== undefined ? theme[Number(number)] : undefined;
	if (!hex) return undefined;
	const tint = Number(attribute(tag, 'tint') ?? 0);
	if (Number.isFinite(tint)) hex = tinted(hex, Math.max(-1, Math.min(1, tint)));
	return `#${hex}`;
}
/** What Wabi has no place for, found on the way. */
export interface LeftLooks { fonts?: true; lines?: true; other?: true; formats?: true }
interface FileLooks { looks: CellStyle[]; missing: LeftLooks[]; /** `more`: something beside the colors, which a rule here can't do. */
	rules: ((Pick<CfRule, 'fill' | 'color' | 'bold'> & { more?: true }) | null)[] }

/** The looks a file numbers, in its own order: a cell says only the number. Number codes come with the cell. */
export function looksIn(styles: string, theme: string[]): FileLooks {
	const fontOf = (xml: string) => {
		const color = colorOf(first(xml, 'color')?.tag, theme), name = first(xml, 'name'), size = first(xml, 'sz');
		return {
			look: { ...(on(xml, 'b') ? { bold: true } : {}), ...(on(xml, 'i') ? { italic: true } : {}), ...(on(xml, 'u') ? { underline: true } : {}), ...(color && color !== '#000000' ? { color } : {}) } as CellStyle,
			face: `${name && attribute(name.tag, 'val')} ${size && attribute(size.tag, 'val')}`, other: on(xml, 'strike') || !!first(xml, 'vertAlign')
		};
	};
	const fillOf = (xml: string) => {
		const pattern = first(xml, 'patternFill'), kind = pattern && attribute(pattern.tag, 'patternType');
		return { fill: kind === 'solid' ? colorOf(first(pattern!.inner, 'fgColor')?.tag, theme) : undefined, other: !!first(xml, 'gradientFill') || !!(kind && !['solid', 'none', 'gray125'].includes(kind)) };
	};
	const list = (outer: string, name: string) => [...elements(first(styles, outer)?.inner ?? '', name)];
	const fonts = list('fonts', 'font').map(({ inner }) => fontOf(inner)), fills = list('fills', 'fill').map(({ inner }) => fillOf(inner));
	const borders = list('borders', 'border').map(({ inner }) => {
		const sides = ['left|start', 'right|end', 'top', 'bottom', 'diagonal'].map((side) => first(inner, `(?:${side})`)), style = (one: (typeof sides)[number]) => attribute(one?.tag ?? '', 'style') ?? 'none';
		// Wabi's frame is thin and has the colour of the text.
		return { sides: sides.map((one) => style(one) !== 'none'), fancy: sides.some((one) => !['none', 'thin', 'hair'].includes(style(one)) || (style(one) !== 'none' && ![undefined, '#000000'].includes(colorOf(first(one!.inner, 'color')?.tag, theme)))) };
	});
	const looks: CellStyle[] = [], missing: LeftLooks[] = [], codes = new Map(list('numFmts', 'numFmt').map(({ tag }) => [attribute(tag, 'numFmtId'), attribute(tag, 'formatCode') ?? '']));
	for (const { tag, inner } of list('cellXfs', 'xf')) {
		const font = fonts[Number(attribute(tag, 'fontId') ?? 0)], fill = fills[Number(attribute(tag, 'fillId') ?? 0)], { sides, fancy } = borders[Number(attribute(tag, 'borderId') ?? 0)] ?? { sides: [], fancy: false };
		const placed = first(inner, 'alignment')?.tag ?? '', across = attribute(placed, 'horizontal') ?? '', framed = sides.slice(0, 4).every(Boolean) && sides.length > 0;
		// White is what an empty sheet looks like anyway, and in a dark theme it would be a bright patch.
		const color = fill?.fill && fill.fill !== '#ffffff' ? fill.fill : undefined;
		looks.push({
			...font?.look, ...(color ? { fill: color } : {}), ...(framed ? { border: true } : {}), ...(/^(?:1|true)$/.test(attribute(placed, 'wrapText') ?? '') ? { wrap: true } : {}),
			...(['left', 'center', 'right'].includes(across) ? { align: across as CellStyle['align'] } : across === 'centerContinuous' ? { align: 'center' as const } : {})
		});
		missing.push({
			...(font && fonts[0] && font.face !== fonts[0].face ? { fonts: true as const } : {}), ...(!framed && sides.some(Boolean) || sides[4] || fancy ? { lines: true as const } : {}),
			...(font?.other || fill?.other || /\s(?:textRotation|indent)="[1-9]|\svertical="(?:center|justify|distributed)"|\shorizontal="(?:justify|distributed|fill)"|\sshrinkToFit="(?:1|true)"/.test(placed)
				// Text on several lines begins at the top here too.
				|| (/\svertical="top"/.test(placed) && !/\swrapText="(?:1|true)"/.test(placed)) ? { other: true as const } : {}),
			...(canKeep(codes.get(attribute(tag, 'numFmtId')) ?? '') ? {} : { formats: true as const })
		});
	}
	const rules = list('dxfs', 'dxf').map(({ inner }) => {
		const font = first(inner, 'font'), look = font ? fontOf(font.inner).look : {}, pattern = first(first(inner, 'fill')?.inner ?? '', 'patternFill')?.inner ?? '';
		const fill = colorOf(first(pattern, 'bgColor')?.tag, theme) ?? colorOf(first(pattern, 'fgColor')?.tag, theme);
		const more = look.italic || look.underline || /<(?:\w+:)?(?:strike|numFmt|(?:left|right|top|bottom) style)\b/.test(inner) ? { more: true as const } : {};
		return fill || look.color || look.bold ? { ...more, ...(fill ? { fill } : {}), ...(look.color ? { color: look.color } : {}), ...(look.bold ? { bold: true } : {}) } : null;
	});
	return { looks, missing, rules };
}
/** The number of the look of each cell on a sheet. */
export function numbersOfLooks(sheet: string): Map<string, number> {
	const found = new Map<string, number>();
	for (const [tag] of sheet.matchAll(/<(?:\w+:)?c\s[^>]*>/g)) {
		const cell = attribute(tag, 'r'), look = attribute(tag, 's');
		if (cell && look) found.set(cell, Number(look));
	}
	return found;
}

/* ---- Out ---- */

const argb = (color: string) => `FF${color.slice(1).toUpperCase()}`;
/** A backup somebody changed by hand can say anything here. Only a color gets into the file. */
const real = (said: unknown) => (typeof said === 'string' && /^#[0-9a-f]{6}$/i.test(said) ? said : undefined);
/** Collects the looks of a workbook and writes them as the style part of its file. */
export class LookSheet {
	private codes = ['General'];
	private fonts = [`<font><sz val="11"/><color theme="1"/><name val="Calibri"/><family val="2"/><scheme val="minor"/></font>`];
	private fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
	private looks = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
	private rules: string[] = [];
	private known = new Map<string, number>();
	private place(list: string[], one: string): number {
		const at = list.indexOf(one);
		return at >= 0 ? at : list.push(one) - 1;
	}
	/** The number of a look. Text that has to stay text gets that code, so typing over it keeps leading zeros. */
	number(said: CellStyle, value?: unknown): number {
		const style = { ...said, color: real(said.color), fill: real(said.fill), align: (['left', 'center', 'right'] as const).find((one) => one === said.align) };
		const code = codeOf(style, value), key = JSON.stringify([code, !!style.bold, !!style.italic, !!style.underline, style.color ?? '', style.fill ?? '', !!style.border, style.align ?? '', !!style.wrap]);
		const known = this.known.get(key);
		if (known !== undefined) return known;
		const color = style.color ? `<color rgb="${argb(style.color)}"/>` : '<color theme="1"/>';
		const font = this.place(this.fonts, `<font>${style.bold ? '<b/>' : ''}${style.italic ? '<i/>' : ''}${style.underline ? '<u/>' : ''}<sz val="11"/>${color}<name val="Calibri"/><family val="2"/><scheme val="minor"/></font>`);
		const fill = style.fill ? this.place(this.fills, `<fill><patternFill patternType="solid"><fgColor rgb="${argb(style.fill)}"/><bgColor indexed="64"/></patternFill></fill>`) : 0;
		const format = code === 'General' ? 0 : code === '@' ? 49 : 163 + this.place(this.codes, code);
		const placed = style.align || style.wrap ? `<alignment${style.align ? ` horizontal="${style.align}"` : ''}${style.wrap ? ' vertical="top" wrapText="1"' : ''}/>` : '';
		const look = `<xf numFmtId="${format}" fontId="${font}" fillId="${fill}" borderId="${style.border ? 1 : 0}" xfId="0"${format ? ' applyNumberFormat="1"' : ''}${font ? ' applyFont="1"' : ''}${fill ? ' applyFill="1"' : ''}${style.border ? ' applyBorder="1"' : ''}${placed ? ` applyAlignment="1">${placed}</xf>` : '/>'}`;
		const at = this.place(this.looks, look);
		this.known.set(key, at);
		return at;
	}
	/** The number of the colours of a colour rule. */
	rule({ bold, ...said }: Pick<CfRule, 'fill' | 'color' | 'bold'>): number {
		const fill = real(said.fill), color = real(said.color);
		const font = bold || color ? `<font>${bold ? '<b/>' : ''}${color ? `<color rgb="${argb(color)}"/>` : ''}</font>` : '';
		return this.place(this.rules, `<dxf>${font}${fill ? `<fill><patternFill><bgColor rgb="${argb(fill)}"/></patternFill></fill>` : ''}</dxf>`);
	}
	toString(): string {
		const list = (name: string, items: string[]) => `<${name} count="${items.length}">${items.join('')}</${name}>`, line = (side: string) => `<${side} style="thin"><color auto="1"/></${side}>`;
		const codes = this.codes.slice(1).map((code, i) => `<numFmt numFmtId="${164 + i}" formatCode="${escaped(code)}"/>`);
		return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${codes.length ? list('numFmts', codes) : ''}${list('fonts', this.fonts)}${list('fills', this.fills)}`
			+ `${list('borders', ['<border><left/><right/><top/><bottom/><diagonal/></border>', `<border>${line('left')}${line('right')}${line('top')}${line('bottom')}<diagonal/></border>`])}<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>`
			+ `${list('cellXfs', this.looks)}<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>${list('dxfs', this.rules)}<tableStyles count="0" defaultTableStyle="TableStyleMedium9" defaultPivotStyle="PivotStyleMedium4"/></styleSheet>`;
	}
}

/* ---- Colour rules ---- */

const text = (value: string) => `"${value.replaceAll('"', '""')}"`;
const isNumber = (value: string) => value.trim() !== '' && Number.isFinite(Number(value));
/** A colour rule as Excel writes it. `cell` is the first cell of its area, `area` all of it. */
export function ruleOut(rule: CfRule, area: string, cell: string, look: number, order: number): string {
	const a = rule.a ?? '', b = rule.b ?? '', value = isNumber(a) ? String(Number(a)) : text(a), first = cell.replace(/\$/g, '');
	const written = (attributes: string, ...formulas: string[]) => `<conditionalFormatting sqref="${area}"><cfRule ${attributes} dxfId="${look}" priority="${order}">${formulas.map((formula) => `<formula>${escaped(formula)}</formula>`).join('')}</cfRule></conditionalFormatting>`;
	switch (rule.op) {
		// Excel puts text above every number, Wabi colours numbers only.
		case 'gt': case 'gte': return written('type="expression"', `AND(ISNUMBER(${first}),${first}${rule.op === 'gt' ? '>' : '>='}${value})`);
		case 'lt': case 'lte': return written('type="expression"', `AND(ISNUMBER(${first}),${first}${rule.op === 'lt' ? '<' : '<='}${value})`);
		case 'between': return written('type="cellIs" operator="between"', String(Math.min(Number(a), Number(b))), String(Math.max(Number(a), Number(b))));
		case 'eq': return written('type="cellIs" operator="equal"', value);
		case 'neq': return written('type="cellIs" operator="notEqual"', value);
		case 'contains': return written(`type="containsText" operator="containsText" text="${escaped(a)}"`, `NOT(ISERROR(SEARCH(${text(sought(a))},${first})))`);
		case 'notcontains': return written(`type="notContainsText" operator="notContains" text="${escaped(a)}"`, `ISERROR(SEARCH(${text(sought(a))},${first}))`);
		case 'begins': return written(`type="beginsWith" operator="beginsWith" text="${escaped(a)}"`, `LEFT(${first},${a.length})=${text(a)}`);
		case 'ends': return written(`type="endsWith" operator="endsWith" text="${escaped(a)}"`, `RIGHT(${first},${a.length})=${text(a)}`);
		case 'empty': return written('type="containsBlanks"', `LEN(TRIM(${first}))=0`);
		case 'notempty': return written('type="notContainsBlanks"', `LEN(TRIM(${first}))>0`);
		case 'error': return written('type="containsErrors"', `ISERROR(${first})`);
	}
}
const sought = (words: string) => words.replace(/[~*?]/g, '~$&');
const COMPARES: Record<string, CfRule['op']> = { greaterThan: 'gt', greaterThanOrEqual: 'gte', lessThan: 'lt', lessThanOrEqual: 'lte', equal: 'eq', notEqual: 'neq', between: 'between' };
const TEXTS: Record<string, CfRule['op']> = { containsText: 'contains', notContainsText: 'notcontains', beginsWith: 'begins', endsWith: 'ends' };
const STATES: Record<string, CfRule['op']> = { containsBlanks: 'empty', notContainsBlanks: 'notempty', containsErrors: 'error' };
/** What Wabi can say with a rule of its own; null for the rest (scales, bars, icons, formulas). */
export function ruleIn(tag: string, inner: string): Pick<CfRule, 'op' | 'a' | 'b'> | null {
	const type = attribute(tag, 'type') ?? '', formulas = [...elements(inner, 'formula')].map((one) => plain(one.inner).trim());
	if (STATES[type]) return { op: STATES[type] };
	if (TEXTS[type]) {
		const a = attribute(tag, 'text');
		return a && a.length <= 200 ? { op: TEXTS[type], a } : null;
	}
	if (type === 'expression') {
		// The way ruleOut writes its comparisons.
		const own = /^AND\(ISNUMBER\(([A-Z]+\d+)\),\1(>=|<=|>|<)(-?\d+(?:\.\d+)?(?:E[+-]?\d+)?)\)$/i.exec(formulas[0] ?? '');
		return own ? { op: ({ '>': 'gt', '>=': 'gte', '<': 'lt', '<=': 'lte' } as const)[own[2] as '>'], a: own[3] } : null;
	}
	const op = type === 'cellIs' ? COMPARES[attribute(tag, 'operator') ?? ''] : undefined;
	if (!op) return null;
	const values = formulas.map((formula) => (isNumber(formula) ? formula : /^"(?:[^"]|"")*"$/.test(formula) ? formula.slice(1, -1).replaceAll('""', '"') : null));
	if (values.length !== (op === 'between' ? 2 : 1) || values.some((value) => !value || value.length > 200) || (!['eq', 'neq'].includes(op) && !values.every((value) => isNumber(value!)))) return null;
	return { op, a: values[0]!, ...(op === 'between' ? { b: values[1]! } : {}) };
}
