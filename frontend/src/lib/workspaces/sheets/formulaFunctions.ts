/**
 * Pure helpers for the extended function set: argument counts, Excel date serials, TEXT formats,
 * wildcard matching and text-to-number parsing. Nothing here reads the workbook; failures return
 * null and the caller turns them into the explicit Excel error code.
 */
import { numberText, roundTo } from './numbers';

/** [min, max] argument counts of every function. */
export const ARITY: Record<string, [number, number]> = {
	SUM: [1, 128], AVERAGE: [1, 128], MIN: [1, 128], MAX: [1, 128], COUNT: [1, 128], COUNTA: [1, 128], IF: [2, 3], AND: [1, 128], OR: [1, 128],
	ROUND: [1, 2], COUNTIF: [2, 2], SUMIF: [2, 3], ABS: [1, 1], NOT: [1, 1], CONCAT: [1, 128],
	IFERROR: [2, 2], IFNA: [2, 2], IFS: [2, 128], SWITCH: [3, 128], XOR: [1, 128],
	ISNUMBER: [1, 1], ISTEXT: [1, 1], ISBLANK: [1, 1], ISERROR: [1, 1], ISNA: [1, 1],
	INT: [1, 1], MOD: [2, 2], POWER: [2, 2], SQRT: [1, 1], ROUNDUP: [2, 2], ROUNDDOWN: [2, 2],
	CEILING: [2, 2], FLOOR: [2, 2], SIGN: [1, 1], PRODUCT: [1, 128], MEDIAN: [1, 128], MODE: [1, 128],
	STDEV: [1, 128], LARGE: [2, 2], SMALL: [2, 2], RANK: [2, 3],
	AVERAGEIF: [2, 3], SUMIFS: [3, 127], COUNTIFS: [2, 128], AVERAGEIFS: [3, 127], MAXIFS: [3, 127], MINIFS: [3, 127],
	LEFT: [1, 2], RIGHT: [1, 2], MID: [3, 3], LEN: [1, 1], TRIM: [1, 1], UPPER: [1, 1], LOWER: [1, 1], PROPER: [1, 1],
	SUBSTITUTE: [3, 4], FIND: [2, 3], SEARCH: [2, 3], TEXT: [2, 2], VALUE: [1, 1], TEXTJOIN: [3, 128], REPT: [2, 2], EXACT: [2, 2],
	TODAY: [0, 0], NOW: [0, 0], DATE: [3, 3], YEAR: [1, 1], MONTH: [1, 1], DAY: [1, 1], WEEKDAY: [1, 2],
	EDATE: [2, 2], EOMONTH: [2, 2], DATEDIF: [3, 3],
	ROW: [0, 1], COLUMN: [0, 1], ROWS: [0, 1], COLUMNS: [0, 1],
	VLOOKUP: [3, 4], HLOOKUP: [3, 4], XLOOKUP: [3, 6], INDEX: [2, 3], MATCH: [2, 3], LOOKUP: [2, 3], CHOOSE: [2, 128], OFFSET: [3, 5],
	SUMPRODUCT: [1, 128], SUBTOTAL: [2, 128], COUNTBLANK: [1, 1], SUMSQ: [1, 128], CONCATENATE: [1, 128],
	RAND: [0, 0], RANDBETWEEN: [2, 2], PI: [0, 0], EXP: [1, 1], LN: [1, 1], LOG: [1, 2], LOG10: [1, 1], SIN: [1, 1], COS: [1, 1], TAN: [1, 1], RADIANS: [1, 1], DEGREES: [1, 1],
	TRUNC: [1, 2], MROUND: [2, 2], EVEN: [1, 1], ODD: [1, 1], ISEVEN: [1, 1], ISODD: [1, 1], FACT: [1, 1], GCD: [1, 128], LCM: [1, 128],
	'STDEV.S': [1, 128], 'STDEV.P': [1, 128], STDEVP: [1, 128], VAR: [1, 128], 'VAR.S': [1, 128], 'VAR.P': [1, 128], VARP: [1, 128],
	'RANK.EQ': [2, 3], 'MODE.SNGL': [1, 128], PERCENTILE: [2, 2], 'PERCENTILE.INC': [2, 2], QUARTILE: [2, 2], 'QUARTILE.INC': [2, 2],
	ISERR: [1, 1], ISLOGICAL: [1, 1], ISNONTEXT: [1, 1], NA: [0, 0], N: [1, 1], T: [1, 1],
	TIME: [3, 3], HOUR: [1, 1], MINUTE: [1, 1], SECOND: [1, 1], DATEVALUE: [1, 1], TIMEVALUE: [1, 1], DAYS: [2, 2], WORKDAY: [2, 3], NETWORKDAYS: [2, 3], WEEKNUM: [1, 2], ISOWEEKNUM: [1, 1],
	PMT: [3, 5], PV: [3, 5], FV: [3, 5], NPER: [3, 5], NPV: [2, 128],
	REPLACE: [4, 4], CLEAN: [1, 1], CHAR: [1, 1], CODE: [1, 1], UNICHAR: [1, 1],
	UNIQUE: [1, 3], FILTER: [2, 3], SORT: [1, 4], SORTBY: [2, 127], SEQUENCE: [1, 4], TRANSPOSE: [1, 1]
};

/** Excel's longest cell text; longer results are #VALUE! rather than silently huge strings. */
export const MAX_TEXT = 32767;

/*
 * Dates are Excel serial numbers in the 1900 system. Excel wrongly treats 1900 as a leap year, so
 * its serial 60 is the non-existent 1900-02-29. Counting days from 1899-12-30 reproduces Excel
 * exactly for every date from 1900-03-01 (serial 61) onwards, which is also what model.ts
 * formatValue uses. Dates from 1900-01-01 to 1900-02-28 sit one day later on that count than in
 * Excel, so they are shifted down by one here (1900-01-01 is serial 1, 1900-02-28 is 59), serial
 * 60 round-trips to the fake 1900-02-29, and serial 0 is Excel's "1900-01-00".
 */
const EPOCH = Date.UTC(1899, 11, 30);
export const MAX_SERIAL = 2958465; // 9999-12-31

const utcDays = (y: number, m: number, d: number) => {
	// setUTCFullYear, because Date.UTC maps the years 0-99 onto 1900-1999.
	const t = new Date(0);
	t.setUTCFullYear(y, m - 1, d);
	return Math.round((t.getTime() - EPOCH) / 86400000);
};

export function daysInMonth(y: number, m: number) {
	const t = new Date(0);
	t.setUTCFullYear(y, m, 0);
	return t.getUTCDate();
}

/** Excel DATE: month and day may overflow; years 0-1899 count from 1900. Null is #NUM!. */
export function dateToSerial(year: number, month: number, day: number): number | null {
	let y = Math.trunc(year);
	if (y >= 0 && y < 1900) y += 1900;
	if (y < 0 || y > 9999) return null;
	const m = Math.trunc(month), d = Math.trunc(day);
	if (y === 1900 && m === 2 && d === 29) return 60;
	const days = utcDays(y, m, d);
	const serial = days < 61 ? days - 1 : days;
	return serial < 0 || serial > MAX_SERIAL ? null : serial;
}

export interface Ymd { y: number; m: number; d: number }

export function serialToDate(serial: number): Ymd | null {
	const s = Math.floor(serial);
	if (!(s >= 0) || s > MAX_SERIAL) return null;
	if (s === 0) return { y: 1900, m: 1, d: 0 };
	if (s === 60) return { y: 1900, m: 2, d: 29 };
	const t = new Date(EPOCH + (s < 60 ? s + 1 : s) * 86400000);
	return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

/** 0 = Sunday ... 6 = Saturday. Serial 1 is a "Sunday" in Excel, so the quirk falls out naturally. */
export const weekdayIndex = (serial: number) => (((Math.floor(serial) - 1) % 7) + 7) % 7;

/** WEEKDAY return types 1, 2, 3 and 11-17. Null for an unknown type. */
export function weekday(serial: number, type: number): number | null {
	const i = weekdayIndex(serial);
	if (type === 1) return i + 1;
	if (type === 2) return ((i + 6) % 7) + 1;
	if (type === 3) return (i + 6) % 7;
	if (type >= 11 && type <= 17) return ((i - (type === 17 ? 0 : type - 10) + 7) % 7) + 1;
	return null;
}

/** WEEKNUM: 1 and 17 start weeks on Sunday, 2 and 11 on Monday, 12 to 16 on the days after; 21 counts as ISO does. */
export function weekNumber(serial: number, type: number): number | null {
	const day = Math.floor(serial), date = serialToDate(day);
	if (!date) return null;
	if (type === 21) {
		// The week belongs to the year its Thursday lies in.
		const thursday = day - ((weekdayIndex(day) + 6) % 7) + 3, year = serialToDate(thursday);
		return year && Math.floor((thursday - dateToSerial(year.y, 1, 1)!) / 7) + 1;
	}
	const start = type === 1 ? 0 : type === 2 ? 1 : type >= 11 && type <= 17 ? (type - 10) % 7 : null;
	if (start === null) return null;
	const january = dateToSerial(date.y, 1, 1)!;
	return Math.floor((day - january + ((weekdayIndex(january) - start + 7) % 7)) / 7) + 1;
}

export function shiftMonths(serial: number, months: number, endOfMonth: boolean): number | null {
	const from = serialToDate(serial);
	if (!from) return null;
	if (!endOfMonth && months === 0) return Math.floor(serial);
	const total = from.y * 12 + (from.m - 1) + months;
	const y = Math.floor(total / 12), m = total - y * 12 + 1;
	if (y < 1900 || y > 9999) return null;
	const last = daysInMonth(y, m);
	return dateToSerial(y, m, endOfMonth ? last : Math.min(from.d, last));
}

/** DATEDIF units Y, M, D, MD, YM, YD for start <= end serials. Null is #NUM!. */
export function dateDif(start: number, end: number, unit: string): number | null {
	const a = serialToDate(start), b = serialToDate(end);
	if (!a || !b || start > end) return null;
	switch (unit.toUpperCase()) {
		case 'Y': return b.y - a.y - (b.m < a.m || (b.m === a.m && b.d < a.d) ? 1 : 0);
		case 'M': return (b.y - a.y) * 12 + b.m - a.m - (b.d < a.d ? 1 : 0);
		case 'D': return Math.floor(end) - Math.floor(start);
		case 'MD': {
			if (b.d >= a.d) return b.d - a.d;
			const pm = b.m === 1 ? 12 : b.m - 1, py = b.m === 1 ? b.y - 1 : b.y;
			return b.d + daysInMonth(py, pm) - a.d;
		}
		case 'YM': return (((b.m - a.m - (b.d < a.d ? 1 : 0)) % 12) + 12) % 12;
		case 'YD': {
			let anchor = dateToSerial(b.y, a.m, a.d);
			if (anchor !== null && anchor > Math.floor(end)) anchor = dateToSerial(b.y - 1, a.m, a.d);
			return anchor === null ? null : Math.floor(end) - anchor;
		}
		default: return null;
	}
}

/** Strict yyyy-mm-dd, the one date text accepted by VALUE and the date functions. */
export function parseIsoDate(text: string): number | null {
	const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text.trim());
	if (!m) return null;
	const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
	if (y < 1900 || mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return null;
	return dateToSerial(y, mo, d);
}

/** 12:30, 9:05 pm, 26:15:00 as seconds; hours may go past 24. */
export function timeSeconds(text: string): number | null {
	const m = /^(\d{1,4}):([0-5]\d)(?::([0-5]\d))?\s*(?:([ap])\.?\s?m\.?|น\.?)?$/i.exec(text);
	if (!m) return null;
	let hours = Number(m[1]);
	if (m[4]) {
		if (hours < 1 || hours > 12) return null;
		hours = (hours % 12) + (m[4].toLowerCase() === 'p' ? 12 : 0);
	}
	return hours * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0);
}

/** Text to number for VALUE: plain numbers, 1,234.5, $ amounts, percents, amounts owed in brackets, ISO dates, times and both together. */
export function parseNumberText(text: string): number | null {
	const t = text.trim();
	if (t === '') return null;
	if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) return Number(t);
	const m = /^([+-]?)\$?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(%?)$/.exec(t);
	if (m) {
		const n = Number(m[2].replaceAll(',', '') + (m[3] ?? ''));
		return (m[1] === '-' ? -1 : 1) * (m[4] ? n / 100 : n);
	}
	const owed = /^\((\$?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?)\)$/.exec(t);
	if (owed) return -parseNumberText(owed[1])!;
	const [, day, clock = t] = /^(\d{4}-\d{1,2}-\d{1,2})(?:[ T]+(\S.*))?$/.exec(t) ?? [], date = day === undefined ? 0 : parseIsoDate(day);
	const time = clock === day ? 0 : timeSeconds(clock);
	return date === null || time === null || (day !== undefined && time >= 86400) ? null : date + time / 86400;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** A day as people write it in a condition: 30/12/2026, 12/30/2026, 30 Dec 2026, Dec 30, 2026. `either`: it could be two days. */
export function writtenDay(text: string): number | 'either' | null {
	const on = (y: number, m: number, d: number) => (y >= 1900 && m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m) ? dateToSerial(y, m, d) : null);
	const m = /^\s*(\d{1,2})([-/.])(\d{1,2})\2(\d{4})\s*$/.exec(text);
	if (m) {
		const [a, b, y] = [Number(m[1]), Number(m[3]), Number(m[4])], first = on(y, b, a), second = m[2] === '.' ? null : on(y, a, b);
		return first !== null && second !== null && first !== second ? 'either' : first ?? second;
	}
	const [, day, name, year] = /^\s*(\d{1,2})[\s-]+([a-z]{3,9})\.?[\s-]+(\d{4})\s*$/i.exec(text) ?? [], [, name2, day2, year2] = /^\s*([a-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})\s*$/i.exec(text) ?? [];
	const word = (name ?? name2)?.toLowerCase(), month = word ? MONTHS.findIndex((one) => one.toLowerCase() === word || one.slice(0, 3).toLowerCase() === word) + 1 : 0;
	return month ? on(Number(year ?? year2), month, Number(day ?? day2)) : null;
}
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const COLORS = /^\[(?:red|blue|green|black|white|yellow|magenta|cyan|color ?\d+)\]/i;
/** What stands around the digits: signs as they are, "kg" without its quotes. Null for a letter without them. */
function around(part: string): string | null {
	let out = '';
	for (const [all, quoted, escaped, wide, plain] of part.matchAll(/"([^"]*)"|\\(.)|_(.)|([$€£¥฿₹%()+\-\/:!&'~{}=<> ])|./gsu)) {
		if (quoted === undefined && !escaped && !wide && !plain) return null;
		out += quoted ?? escaped ?? (wide ? ' ' : (plain ?? all));
	}
	return out;
}
/** One part of a format: 0 always shows a digit, # only where there is one, and a comma at the end counts in thousands. */
function formatPart(n: number, format: string, signed: boolean): string | null {
	const m = /^((?:"[^"]*"|\\.|_.|[^0#."\\_])*)([0#][0#,]*)(?:\.([0#]*))?(,*)((?:"[^"]*"|\\.|_.|[^0#."\\_,])*)$/su.exec(format.replace(COLORS, ''));
	const before = m && around(m[1]), behind = m && around(m[5]);
	if (!m || before === null || behind === null || !(Math.abs(n) < 1e21)) return null;
	const digits = m[2].replace(/,+$/, ''), thousands = m[2].length - digits.length + m[4].length, places = m[3] ?? '', percent = /%/.test((m[1] + m[5]).replace(/"[^"]*"|\\./gsu, ''));
	const rounded = roundTo((percent ? n * 100 : n) / 1000 ** thousands, places.length, 'nearest');
	let [whole, fraction = ''] = Math.abs(rounded).toFixed(places.length).split('.');
	whole = (whole === '0' ? '' : whole).padStart(digits.replace(/[^0]/g, '').length, '0');
	if (digits.includes(',')) whole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
	while (fraction.length > places.lastIndexOf('0') + 1 && fraction.endsWith('0')) fraction = fraction.slice(0, -1);
	return (signed && rounded < 0 ? '-' : '') + before + whole + (m[3] === undefined ? '' : `.${fraction}`) + behind;
}
/** 0;(0);"none": one part for numbers above zero, one below it, which says itself that it is below, and one for zero. */
function formatNumber(n: number, format: string): string | null {
	const parts = format.match(/(?:"[^"]*"|\\.|[^;"\\])+|(?<=;|^)(?=;|$)/gsu) ?? [];
	if (parts.length < 2) return formatPart(n, format, true);
	const part = n > 0 || (n === 0 && parts.length < 3) ? parts[0] : n < 0 ? parts[1] : parts[2];
	return /[0#]/.test(part.replace(/"[^"]*"|\\./gsu, '')) ? formatPart(Math.abs(n), part, false) : around(part.replace(COLORS, ''));
}

function formatDate(serial: number, format: string): string | null {
	const lower = format.toLowerCase(), clock = /[hs]/.test(lower), seconds = Math.round(serial * 86400);
	const date = serialToDate(clock ? Math.floor(seconds / 86400) : serial);
	if (!date || serial < 0) return null;
	const pattern = /yyyy|yy|mmmm|mmm|mm|m|dddd|ddd|dd|d|\[h\]|hh|h|ss|s|am\/pm|[-/., :]/y, time = seconds % 86400;
	const hours = Math.floor(time / 3600), half = lower.includes('am/pm'), two = (x: number) => String(x).padStart(2, '0');
	let at = 0, out = '', hasCode = false, last = '';
	while (at < lower.length) {
		pattern.lastIndex = at;
		const m = pattern.exec(lower);
		if (!m) return null;
		let code = m[0];
		at += code.length;
		// "m" is the minute behind the hours and before the seconds, and the month everywhere else.
		if (/^mm?$/.test(code) && (/h/.test(last) || /^[^a-z]*s/.test(lower.slice(at)))) code = code === 'm' ? 'minute' : 'minutes';
		if (/[a-z]/.test(code)) { hasCode = true; last = code; }
		const wd = DAYS[weekdayIndex(serial)];
		switch (code) {
			case 'yyyy': out += String(date.y).padStart(4, '0'); break;
			case 'yy': out += String(date.y % 100).padStart(2, '0'); break;
			case 'mmmm': out += MONTHS[date.m - 1]; break;
			case 'mmm': out += MONTHS[date.m - 1].slice(0, 3); break;
			case 'mm': out += String(date.m).padStart(2, '0'); break;
			case 'm': out += date.m; break;
			case 'dddd': out += wd; break;
			case 'ddd': out += wd.slice(0, 3); break;
			case 'dd': out += String(date.d).padStart(2, '0'); break;
			case 'd': out += date.d; break;
			case '[h]': out += Math.floor(seconds / 3600); break;
			case 'hh': case 'h': { const h = half ? hours % 12 || 12 : hours; out += code === 'hh' ? two(h) : h; break; }
			case 'minutes': out += two(Math.floor(time / 60) % 60); break;
			case 'minute': out += Math.floor(time / 60) % 60; break;
			case 'ss': out += two(time % 60); break;
			case 's': out += time % 60; break;
			case 'am/pm': out += hours < 12 ? 'AM' : 'PM'; break;
			default: out += code;
		}
	}
	return hasCode ? out : null;
}

/**
 * TEXT for a number: General; codes such as 0, 0.0#, #,##0.00 and 0% with signs or "words" around them, up to
 * three parts behind ; for numbers above, below and at zero; and codes for days and times built from
 * yyyy yy mmmm mmm mm m dddd ddd dd d [h] hh h mm m ss s am/pm with - / , . : and space.
 * Anything else is null, which the caller reports as #VALUE!.
 */
export function formatText(n: number, format: string): string | null {
	if (format.toLowerCase() === 'general') return numberText(n);
	return formatNumber(n, format) ?? formatDate(n, format);
}

interface Piece { star: boolean; any: boolean; ch: string }

/** COUNTIF holds one pattern against ten thousand cells. */
let taken: { pattern: string; pieces: Piece[] } = { pattern: '', pieces: [] };
const pieces = (pattern: string) => (taken.pattern === pattern ? taken : (taken = { pattern, pieces: takenApart(pattern) })).pieces;
function takenApart(pattern: string): Piece[] {
	const out: Piece[] = [];
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i];
		if (c === '~' && i + 1 < pattern.length) out.push({ star: false, any: false, ch: pattern[++i] });
		else if (c === '*') out.push({ star: true, any: false, ch: '' });
		else out.push({ star: false, any: c === '?', ch: c });
	}
	return out;
}

export const hasWildcard = (pattern: string) => /[*?~]/.test(pattern);

/** Iterative * ? ~ matcher (polynomial, no regex backtracking). Callers lower-case both sides. */
export function wildcardMatch(pattern: string, text: string, prefixOnly = false): boolean {
	const p = prefixOnly ? [...pieces(pattern), { star: true, any: false, ch: '' }] : pieces(pattern);
	let pi = 0, ti = 0, starAt = -1, mark = 0;
	while (ti < text.length) {
		const piece = p[pi];
		if (piece && !piece.star && (piece.any || piece.ch === text[ti])) { pi++; ti++; }
		else if (piece?.star) { starAt = pi++; mark = ti; }
		else if (starAt >= 0) { pi = starAt + 1; ti = ++mark; }
		else return false;
	}
	while (p[pi]?.star) pi++;
	return pi === p.length;
}

/** First 0-based index >= from where the wildcard pattern matches the start of the rest of text, or -1. */
export function wildcardFind(pattern: string, text: string, from: number, tick: () => void): number {
	for (let i = from; i <= text.length; i++) {
		tick();
		if (wildcardMatch(pattern, text.slice(i), true)) return i;
	}
	return -1;
}
