/**
 * What somebody types into a cell, understood the way they write it: 30/12/2026 is a day, 5 % a part, $5 an
 * amount, 1,234 a number and 12:30 a time. The cell keeps the plain number, so every page and every server
 * calculates with it, and its format says how to show it. `editText` turns the number back into what they typed.
 *
 * Formulas are the same in every language: a point for decimals, commas between the parts.
 */
import type { Expr, Ref, Scalar } from './formula';
import type { CellStyle } from './model';
import { dateToSerial, daysInMonth, serialToDate, timeSeconds } from './formulaFunctions';
import { movePoint, numberText } from './numbers';
import { typedNumber } from './values';

/** How a person writes numbers and days. */
export interface Way {
	tag: string;
	decimal: '.' | ',';
	/** What stands between thousands. */
	groups: string;
	order: 'dmy' | 'mdy';
	/** Thousands go in blanks, as in French. */
	blanks: boolean;
	/** 12,34,567, as in India. */
	lakhs: boolean;
	/** Of a pasted list whose order of day and month is clear: what doesn't fit it stays text. */
	exact?: true;
	/** What a bare $ means here. */
	dollar: string;
	months: Map<string, number>;
	/** Years counted from the Buddha, as Thai calendars do: 2569 is 2026. */
	buddhist: boolean;
}
export interface Typed { input: string; style?: CellStyle }

const DOLLARS: Record<string, string> = { MX: 'MXN', AR: 'ARS', CL: 'CLP', CO: 'COP', CA: 'CAD', AU: 'AUD', NZ: 'NZD', SG: 'SGD', HK: 'HKD' };
const MONEY: Record<string, string> = {
	'US$': 'USD', 'A$': 'AUD', 'C$': 'CAD', 'R$': 'BRL', 'MX$': 'MXN', '€': 'EUR', '£': 'GBP', '¥': 'JPY', '฿': 'THB', '₹': 'INR', '₩': 'KRW', '₫': 'VND', '₱': 'PHP', '₽': 'RUB', '₺': 'TRY', '₴': 'UAH', '₪': 'ILS', 'บาท': 'THB'
};
/** Their short sign belongs to one currency only; ¥ and $ belong to several. */
export const OWN_SIGN = new Set(['THB', 'INR', 'KRW', 'VND', 'PHP', 'RUB', 'TRY', 'UAH', 'ILS']);
/** Codes somebody may write beside an amount. "100 CAT" stays text. */
const CODES = new Set('USD THB EUR GBP JPY AUD BRL CAD CHF CNY CZK DKK HKD HUF IDR ILS INR KRW MXN MYR NOK NZD PHP PLN SEK SGD TRY TWD VND ZAR ARS CLP COP PEN'.split(' '));

const ways = new Map<string, Way>();
const monthKey = (name: string) => name.toLowerCase().replaceAll('.', '');
export function wayOf(tag: string): Way {
	let way = ways.get(tag);
	if (way) return way;
	const parts = new Intl.NumberFormat(tag, { useGrouping: true, numberingSystem: 'latn' }).formatToParts(1234567.5), day = new Intl.DateTimeFormat(tag, { year: 'numeric', month: 'numeric', day: 'numeric', calendar: 'gregory' }).formatToParts(0).map((part) => part.type);
	const months = new Map<string, number>();
	for (const language of ['en', tag]) for (const month of ['long', 'short'] as const) {
		const name = new Intl.DateTimeFormat(language, { month, day: 'numeric', timeZone: 'UTC', calendar: 'gregory' });
		for (let m = 0; m < 12; m++) months.set(monthKey(name.formatToParts(Date.UTC(2026, m, 15)).find((part) => part.type === 'month')!.value), m + 1);
	}
	months.set('sept', 9);
	const decimal = parts.find((part) => part.type === 'decimal')?.value === ',' ? ',' : '.', cut = parts.filter((part) => part.type === 'group');
	way = {
		tag, decimal, groups: decimal === ',' ? '.' : ',', blanks: /\s/.test(cut[0]?.value ?? ''), lakhs: parts.some((part) => part.type === 'integer' && part.value === '34'), order: day.indexOf('month') < day.indexOf('day') && day[0] !== 'year' ? 'mdy' : 'dmy',
		dollar: DOLLARS[new Intl.Locale(tag).region ?? ''] ?? 'USD', months, buddhist: new Intl.Locale(tag).language === 'th'
	};
	ways.set(tag, way);
	return way;
}

/* ---- Numbers, parts and money ---- */

interface Read { value: number; text: string; decimals: number; grouped: boolean }
/**
 * "1,234.50" as a number, with how it was written; null when it isn't one. `spaced`: whether 1 234 is one too. It is
 * beside a currency or a percent sign; alone, 612 345 678 is somebody's phone number. The blanks of a web page look
 * the same and count only where thousands are written with them.
 */
function readNumber(text: string, way: Way, spaced = false): Read | null {
	const m = /^([+-]?)(\d[\d.,'\u00a0\u202f ]*|[.,]\d+)((?:[eE][+-]?\d+)?)$/.exec(text.replaceAll('−', '-'));
	if (!m || (!spaced && (way.blanks ? / / : /[ \u00a0\u202f]/).test(m[2]))) return null;
	let body = m[2], grouped = false;
	const spaces = body.replaceAll(/[\u00a0\u202f ']/g, ' ');
	const separator = spaces.includes(' ') ? ' ' : way.groups;
	const thousands = new RegExp(`^(?:\\d{1,3}(?:\\${separator}\\d{3})+${way.lakhs ? `|\\d{1,2}(?:\\${separator}\\d{2})+\\${separator}\\d{3}` : ''})(?=$|\\${way.decimal})`).exec(spaces);
	if (thousands) { body = thousands[0].replaceAll(separator, '') + spaces.slice(thousands[0].length); grouped = true; }
	// A point always works for decimals too: it is what the number keys of a keyboard give.
	const plain = /^(\d*)(?:([.,])(\d*))?$/.exec(body);
	if (!plain || (plain[2] === ',' && way.decimal !== ',')) return null;
	const whole = plain[1] || '0', fraction = plain[3] ?? '';
	if (/^0\d/.test(whole)) return null; // 007 is a name, not a number
	const canonical = (m[1] === '-' ? '-' : '') + whole + (fraction ? `.${fraction}` : '') + m[3], value = Number(canonical);
	return Number.isFinite(value) ? { value, text: canonical, decimals: Math.min(10, fraction.length), grouped } : null;
}

function readMoney(text: string, way: Way): { read: Read; currency: string } | null {
	const m = /^([+-]?)\s*(US\$|MX\$|A\$|C\$|R\$|[$€£¥฿₹₩₫₱₽₺₴₪]|[A-Z]{3}(?=[\s\d+-]))?\s*([+-]?)\s*([\d.,][\d.,'\u00a0\u202f ]*?)\s*(US\$|[$€£¥฿₹₩₫₱₽₺₴₪]|บาท|[A-Z]{3})?$/.exec(text.replaceAll('−', '-'));
	if (!m || !m[2] === !m[5] || (m[1] && m[3])) return null;
	const mark = m[2] ?? m[5], currency = mark === '$' ? way.dollar : (MONEY[mark] ?? (CODES.has(mark) ? mark : null));
	const read = currency && readNumber((m[1] || m[3]) + m[4], currency === 'INR' ? { ...way, lakhs: true } : way, true);
	return read ? { read, currency } : null;
}

/* ---- Days and times ---- */

/**
 * The year somebody means with two digits: a birthday lies behind us, a plan at most 20 years ahead. With a Thai
 * calendar on the wall 35 is 2535, a birthday, and only this year or the next is ever written the other way.
 */
function fullYear(year: string, way: Way, now: number): number {
	const y = Number(year);
	if (year.length === 4) return way.buddhist && y >= 2400 && y < 2700 ? y - 543 : y;
	const close = way.buddhist ? [...[2000 + y, 1900 + y].filter((year) => year <= now + 1), 2500 + y - 543] : [2000 + y, 1900 + y];
	return close.filter((year) => year <= now + 20).sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0];
}
function readDay(text: string, way: Way, now: number): number | null {
	// Excel's calendar has a day too many in February 1900; what lies before it stays text.
	const on = (y: number, m: number, d: number) => { const day = y >= 1900 && m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m) ? dateToSerial(y, m, d) : null; return day !== null && day > 60 ? day : null; };
	let m = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})$/.exec(text);
	if (m) return on(fullYear(m[1], way, now), Number(m[3]), Number(m[4]));
	m = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d{2})$/.exec(text);
	if (m && m[2] !== '/' && m[4].length === 2) return null; // 2.4.10 is a chapter and 01-02-03 a shelf
	if (m) {
		const first = Number(m[1]), second = Number(m[3]), year = fullYear(m[4], way, now), dayFirst = m[2] === '.' || way.order === 'dmy';
		const written = dayFirst ? on(year, second, first) : on(year, first, second);
		return written !== null || way.exact ? written : dayFirst ? on(year, first, second) : on(year, second, first);
	}
	// 30 Dec 2026, 30 de diciembre de 2026, 30 ธ.ค. 2569, Dec 30, 2026
	const words = /^(\d{1,2})[\s-]+(?:de\s+)?([\p{L}\p{M}.]+)[\s-]+(?:del?\s+)?(\d{4}|\d{2})$/u.exec(text), turned = /^([\p{L}\p{M}.]+)\s+(\d{1,2}),?\s+(\d{4})$/u.exec(text);
	const [day, name, year] = words ? [words[1], words[2], words[3]] : turned ? [turned[2], turned[1], turned[3]] : [];
	const month = name && way.months.get(monthKey(name));
	return month ? on(fullYear(year!, way, now), month, Number(day)) : null;
}
/* ---- What was typed ---- */

/** Decimals are fixed only where the format alone would show fewer than somebody typed: a sum of 5 and 5.50 must not read 11. */
const digits = (read: Read, shown: number): CellStyle => (read.decimals > shown ? { precision: read.decimals } : {});

/**
 * `style`: how the cell looks now. A format somebody chose stays, unless what they typed says otherwise itself.
 * `times`: whether this spreadsheet can keep a time (sharedLimits.ts); without it 12:30 stays text, as before.
 */
export function understand(typed: string, way: Way, style: CellStyle = {}, times = true, now = new Date().getFullYear()): Typed {
	const text = typed.trim(), format = style.format ?? 'general';
	if (!text || typed.startsWith('=') || typed.startsWith("'") || text.length > 60) return { input: typed };
	// In a cell for text, 640 is a room and no number, as in Excel.
	if (format === 'text') return { input: typedNumber(text) !== null || Number.isFinite(Number(text)) || /^(true|false)$/i.test(text) ? `'${typed}` : typed };
	const as = (value: number | string, next?: CellStyle): Typed => ({ input: typeof value === 'number' ? String(value) : value, ...(next && next.format !== format ? { style: next } : {}) });

	// (500) and 1,234.50- are what lists from a bank say for money that went out.
	const owed = /^\(\s*([^()+\s-][^()+-]*)\)$/.exec(text) ?? /^([^()+\s-][^()+-]*\d[.,]\d[^()+-]*)-$/.exec(text);
	if (owed && readDay(owed[1].trim(), way, now) === null) {
		const amount = understand(owed[1].trim(), way, style, false, now);
		// (081) is an area code: what stays text in brackets stays what was typed.
		return /^(?!0\d)\d/.test(amount.input) && Number.isFinite(Number(amount.input)) ? { ...amount, input: Number(amount.input) ? `-${amount.input}` : '0' } : { input: typed };
	}
	const number = readNumber(text, way);
	if (number) {
		// A number too long to calculate with is somebody's card or parcel; its last digits matter.
		// So does the plus of +66812345678: it is a phone number.
		if ((Number.isInteger(number.value) && !Number.isSafeInteger(number.value) && !/e/i.test(number.text)) || (/^\+\d{10,}$/.test(text) && format === 'general')) return { input: `'${text}` };
		if (format === 'percent' && Math.abs(number.value) >= 1) return as(movePoint(number.value, -2));
		return as(number.text, number.grouped && format === 'general' ? { format: 'number', ...digits(number, 0) } : undefined);
	}
	if (text.endsWith('%')) {
		const part = readNumber(text.slice(0, -1).trim(), way, true);
		return part ? as(movePoint(part.value, -2), { format: 'percent', ...digits(part, 2) }) : { input: typed };
	}
	const money = readMoney(text, way);
	if (money) {
		const { read, currency } = money, known = format === 'currency' && (style.currency || 'USD') === currency;
		return { input: read.text, ...(known ? {} : { style: { format: 'currency', currency } }) };
	}
	const day = readDay(text, way, now);
	if (day !== null) return as(day, format === 'datetime' ? undefined : { format: 'date' });
	if (times) {
		const seconds = timeSeconds(text);
		if (seconds !== null) return as(seconds / 86400, { format: 'time' });
		const both = /^(.*?\d)(?:,?\s+|T)(\d{1,2}:.*)$/.exec(text), date = both && readDay(both[1], way, now), time = both && timeSeconds(both[2]);
		if (typeof date === 'number' && typeof time === 'number' && time < 86400) return as(date + time / 86400, { format: 'datetime' });
	}
	return { input: typed };
}
/** Whether a text would become a day or a time if somebody typed it, or ends with a time of day: "Mon 08:59". */
export const saysMoment = (text: string, way: Way) => /(?:^|[\s'–-])(?:[01]\d|2[0-3]):[0-5]\d$/.test(text) || ['date', 'time', 'datetime'].includes(understand(text.replace(/^'/, ''), way).style?.format ?? '');

/**
 * How the values of one pasted column are written. A list comes from one place: with 3/30/2026 in it 3/4/2026 is a
 * day in March, and with 1.25 in it 1.125 is a little more than one, whoever pastes it.
 */
export function wayOfList(list: string[], way: Way): Way {
	const turned = way.decimal === ',' ? '.' : ',', numbers = list.flatMap((text) => /^[^\d]{0,5}(\d[\d.,]*)[^\d]{0,5}$/.exec(text.trim())?.[1] ?? []);
	const strict = (text: string, decimal: string, groups: string) => new RegExp(`^(?:\\d+|\\d{1,3}(?:\\${groups}\\d{3})+)(?:\\${decimal}\\d+)?$`).test(text);
	const days = list.flatMap((text) => { const m = /^(\d{1,2})([-/])(\d{1,2})\2(?:\d{4}|\d{2})(?!\d)/.exec(text.trim()); return m ? [[Number(m[1]), Number(m[3])]] : []; });
	const fits = (order: Way['order']) => days.every(([a, b]) => (order === 'dmy' ? b : a) <= 12), other = way.order === 'dmy' ? 'mdy' : 'dmy';
	return {
		...way,
		...(numbers.some((text) => !strict(text, way.decimal, way.groups)) && numbers.every((text) => strict(text, turned, way.decimal)) ? { decimal: turned, groups: way.decimal, lakhs: false } : {}),
		...(days.length > 1 ? { exact: true as const, ...(!fits(way.order) && fits(other) ? { order: other } : {}) } : {})
	};
}

/* ---- And back ---- */

const two = (n: number) => String(n).padStart(2, '0');
/** Hours, minutes and seconds; working hours add up past 24. */
export function timeText(value: number): string {
	const seconds = Math.round(Math.abs(value) * 86400), rest = seconds % 60;
	return `${value < 0 && seconds ? '-' : ''}${Math.floor(seconds / 3600)}:${two(Math.floor(seconds / 60) % 60)}${rest ? `:${two(rest)}` : ''}`;
}
/** A day as this person writes it, with all four digits of the year. */
function dayText(serial: number, way: Way): string | null {
	const date = serialToDate(serial);
	if (!date || date.y < 1900 || !date.d) return null;
	return (way.order === 'mdy' ? [date.m, date.d, date.y] : [two(date.d), two(date.m), date.y]).join('/');
}
/** 2026-12-30, or 2026-12-30 14:05: what other programs read. */
export function isoText(value: number, time: boolean): string {
	const seconds = Math.round(value * 86400), date = serialToDate(Math.floor(seconds / 86400));
	return date ? `${date.y}-${two(date.m)}-${two(date.d)}${time ? ` ${timeText((seconds % 86400) / 86400).padStart(5, '0')}` : ''}` : numberText(value);
}
const localNumber = (text: string, way: Way) => (way.decimal === ',' ? text.replace('.', ',') : text);

/** What the editor shows for a number, so that typing it again gives the same number. */
export function editText(value: number, style: CellStyle, way: Way, times = true): string {
	const plain = localNumber(numberText(value), way);
	let shown: string | null = null;
	if (style.format === 'percent') shown = `${localNumber(numberText(movePoint(value, 2)), way)}%`;
	else if (style.format === 'date' && Number.isInteger(value)) shown = dayText(value, way);
	else if (style.format === 'time' && value >= 0) shown = timeText(value);
	else if ((style.format === 'datetime' || style.format === 'date') && value >= 1) {
		// Rounded first, so 23:59:59.9 doesn't become the wrong day.
		const seconds = Math.round(value * 86400), day = dayText(Math.floor(seconds / 86400), way);
		shown = day && `${day} ${timeText((seconds % 86400) / 86400)}`;
	}
	if (shown === null) return plain;
	return Math.abs(Number(understand(shown, way, style, times).input) - value) < 1e-9 ? shown : plain;
}
/** What the editor shows for what somebody typed; formulas and text stay as they are. */
export function editInput(input: string, literal: Scalar, style: CellStyle, way: Way, times = true): string {
	// The mark Wabi put there itself; it comes back when the text is typed again.
	if (style.format === 'text' && input.startsWith("'") && understand(input.slice(1), way, style, times).input === input) return input.slice(1);
	return typeof literal === 'number' && !input.startsWith('=') ? editText(literal, style, way, times) : input;
}

/* ---- What a formula gives ---- */

const DAYS = new Set(['DATE', 'TODAY', 'EDATE', 'EOMONTH', 'WORKDAY', 'DATEVALUE']), TIMES = new Set(['TIME', 'TIMEVALUE']), ANY = new Set(['SUMPRODUCT', 'PMT', 'PV', 'FV', 'NPV']), SAME = new Set(['SUM', 'MIN', 'MAX', 'AVERAGE', 'MEDIAN', 'ROUND', 'ROUNDUP', 'ROUNDDOWN', 'ABS', 'IF', 'IFERROR', 'IFNA', 'SUMIF', 'SUMIFS', 'AVERAGEIF', 'AVERAGEIFS', 'MAXIFS', 'MINIFS', 'LARGE', 'SMALL', 'CEILING', 'FLOOR', 'INDEX', 'VLOOKUP', 'HLOOKUP', 'XLOOKUP', 'LOOKUP', 'CHOOSE', 'SUBTOTAL', 'TRUNC', 'MROUND', 'PERCENTILE', 'QUARTILE', 'UNIQUE', 'FILTER', 'SORT', 'SORTBY', 'TRANSPOSE']);
const formatOf = ({ format, precision, currency }: CellStyle): CellStyle | null =>
	!format || format === 'general' || format === 'text' ? null : { format, ...(precision === undefined ? {} : { precision }), ...(currency ? { currency } : {}) };
/** The format a new formula takes from the cells it uses, as Excel does: a sum of money is money, a day plus 7 a day. */
export function resultFormat(expr: Expr, styleAt: (ref: Ref, whole?: 'columns' | 'rows') => CellStyle): CellStyle | null {
	const of = (part: Expr): CellStyle | null => {
		switch (part.type) {
			case 'ref': return formatOf(styleAt(part));
			case 'range': return formatOf(styleAt(part.from, part.whole));
			case 'unary': return of(part.value);
			case 'call': {
				if (DAYS.has(part.name)) return { format: 'date' };
				if (part.name === 'NOW') return { format: 'datetime' };
				if (TIMES.has(part.name)) return { format: 'time' };
				// So many pieces at a price each, or what a loan costs a month.
				if (ANY.has(part.name)) return part.args.map(of).find((style) => style?.format === 'currency') ?? null;
				if (!SAME.has(part.name)) return null;
				// How many there are is no amount and no day.
				if (part.name === 'SUBTOTAL' && !(part.args[0]?.type === 'value' && ![2, 3, 102, 103].includes(Number(part.args[0].value)))) return null;
				// Out of several columns it may be any of them.
				if (part.name === 'INDEX' && part.args[0]?.type === 'range' && part.args[0].from.column !== part.args[0].to.column) return null;
				const args = part.name === 'IF' || part.name === 'CHOOSE' || part.name === 'SUBTOTAL' ? part.args.slice(1)
					: /^(SUM|AVERAGE)IF$/.test(part.name) ? [part.args[2] ?? part.args[0]]
					: part.name === 'LOOKUP' ? part.args.slice(2)
					: /LOOKUP$/.test(part.name) ? [part.name === 'XLOOKUP' ? part.args[2] : part.args[1]].filter(() => part.name === 'XLOOKUP')
					: part.args.slice(0, 1);
				for (const arg of args) { const found = arg && of(arg); if (found) return found; }
				return null;
			}
			case 'binary': {
				const left = of(part.left), right = of(part.right), days = (style: CellStyle | null) => style?.format === 'date' || style?.format === 'datetime';
				if (part.op === '+' || part.op === '-') {
					if (days(left) && days(right)) return null; // the days in between
					if (days(left) || days(right)) return left?.format === 'time' || right?.format === 'time' ? { format: 'datetime' } : days(left) ? left : right;
					return left ?? right;
				}
				const money = [left, right].filter((style) => style?.format === 'currency');
				return (part.op === '*' && money.length === 1) || (part.op === '/' && money.length === 1 && left?.format === 'currency') ? money[0]! : null;
			}
			default: return null;
		}
	};
	return of(expr);
}
