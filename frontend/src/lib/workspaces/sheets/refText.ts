/**
 * Cell references inside formula *text*: find them, shift them for paste, cycle $ with F4.
 *
 * This reads the text the user sees ("=SUM(A1:B2)+Data!$C3"), never the stored expression, so it
 * works on a clipboard that came from another sheet or workbook. The reference shape mirrors the
 * calculator's tokenizer in formula.ts (optional sheet prefix, optional $ on either part, up to
 * four letters, a row from 1). String literals are skipped, and a name followed by "(" such as
 * LOG10( is a function, not a cell.
 */
import { columnIndex, columnName } from './formula';

export interface RefMatch {
	start: number;
	end: number;
	/** The sheet prefix as written, including its "!" (empty when there is none). */
	sheet: string;
	absCol: boolean;
	col: string;
	absRow: boolean;
	row: number;
}

const REF_SOURCE = String.raw`(?<![A-Za-z0-9_.$'])((?:'(?:[^']|'')+'!|[A-Za-z_][A-Za-z0-9_ ]*!)?)(\$?)([A-Za-z]{1,4})(\$?)([1-9]\d*)(?![A-Za-z0-9_(])`;

export function findRefs(text: string): RefMatch[] {
	const pattern = new RegExp(`"(?:[^"]|"")*"|${REF_SOURCE}`, 'g');
	const found: RefMatch[] = [];
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(text))) {
		if (match[3] === undefined) continue; // a string literal
		found.push({
			start: match.index,
			end: match.index + match[0].length,
			sheet: match[1],
			absCol: match[2] === '$',
			col: match[3].toUpperCase(),
			absRow: match[4] === '$',
			row: Number(match[5])
		});
	}
	return found;
}

function render(ref: Pick<RefMatch, 'sheet' | 'absCol' | 'col' | 'absRow' | 'row'>): string {
	return `${ref.sheet}${ref.absCol ? '$' : ''}${ref.col}${ref.absRow ? '$' : ''}${ref.row}`;
}

export interface Limits { rows: number; columns: number }
const DEFAULT_LIMITS: Limits = { rows: 10000, columns: 256 };

const WHOLE = /"(?:[^"]|"")*"|(?<![A-Za-z0-9_.$':])((?:'(?:[^']|'')+'!|[A-Za-z_][A-Za-z0-9_ ]*!)?)(?:(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})|(\$?)([1-9]\d*):(\$?)([1-9]\d*))(?![A-Za-z0-9_.(:$!])/g;
/** Whole columns and rows in the text (A:A, $1:3), moved: columns only sideways, rows only up and down. */
function shiftedWholes(input: string, dr: number, dc: number, limits: Limits) {
	return [...input.matchAll(WHOLE)].flatMap((m) => {
		if (m[3] === undefined && m[7] === undefined) return []; // a string literal
		const columns = m[3] !== undefined, limit = columns ? limits.columns : limits.rows;
		const ends = (columns ? [[m[2], columnIndex(m[3])], [m[4], columnIndex(m[5])]] : [[m[6], Number(m[7]) - 1], [m[8], Number(m[9]) - 1]]) as [string, number][];
		const moved = ends.map(([fixed, index]) => ({ fixed, index: fixed ? index : index + (columns ? dc : dr) }));
		const text = moved.some(({ index }) => index < 0 || index >= limit) ? '#REF!' : m[1] + moved.map(({ fixed, index }) => fixed + (columns ? columnName(index) : index + 1)).join(':');
		return [{ start: m.index, end: m.index + m[0].length, text }];
	});
}

/**
 * The formula as it reads after moving `dr` rows and `dc` columns: relative parts move, parts
 * marked $ stay. A reference pushed off the sheet becomes #REF!, as in Excel. Not a formula: unchanged.
 */
export function shiftFormulaText(input: string, dr: number, dc: number, limits: Limits = DEFAULT_LIMITS): string {
	if (!input.startsWith('=') || (dr === 0 && dc === 0)) return input;
	const cells = findRefs(input).map((ref) => {
		const column = ref.absCol ? columnIndex(ref.col) : columnIndex(ref.col) + dc;
		const row = ref.absRow ? ref.row : ref.row + dr;
		const there = column >= 0 && column < limits.columns && row >= 1 && row <= limits.rows;
		return { start: ref.start, end: ref.end, text: there ? render({ ...ref, col: columnName(column), row }) : '#REF!' };
	});
	let out = '';
	let at = 0;
	for (const { start, end, text } of [...cells, ...shiftedWholes(input, dr, dc, limits)].sort((a, b) => a.start - b.start)) {
		out += input.slice(at, start) + text;
		at = end;
	}
	return out + input.slice(at);
}

/** The formula as it reads from another sheet: what pointed at its own sheet now says which one that is. */
export function fromSheet(input: string, sheetName: string): string {
	if (!input.startsWith('=')) return input;
	let out = '', at = 0;
	const refs = findRefs(input);
	refs.forEach((ref, i) => {
		// In A1:B2 the sheet stands in front once.
		const second = i > 0 && input.slice(refs[i - 1].end, ref.start).trim() === ':';
		out += input.slice(at, ref.start) + (ref.sheet || second ? '' : `'${sheetName.replaceAll("'", "''")}'!`) + input.slice(ref.start, ref.end);
		at = ref.end;
	});
	return out + input.slice(at);
}

export interface CycleResult { text: string; selStart: number; selEnd: number }

// F4: A1 → $A$1 → A$1 → $A1 → A1, keyed by "column absolute, row absolute".
const NEXT: Record<string, [boolean, boolean]> = {
	'00': [true, true],
	'11': [false, true],
	'01': [true, false],
	'10': [false, false]
};

/**
 * F4 on the reference at the caret (or on the references a selection touches). A range such as
 * A1:B2 cycles as one. Returns null when there is no reference there.
 */
export function cycleAbsolute(text: string, start: number, end: number): CycleResult | null {
	const all = findRefs(text);
	const hit = all.filter((ref) => (start === end ? ref.start <= start && start <= ref.end : ref.end > start && ref.start < end));
	if (!hit.length) return null;
	const chosen = new Set(hit);
	for (const ref of hit) {
		if (text[ref.end] === ':') {
			const partner = all.find((other) => other.start === ref.end + 1);
			if (partner) chosen.add(partner);
		}
		if (ref.start > 0 && text[ref.start - 1] === ':') {
			const partner = all.find((other) => other.end === ref.start - 1);
			if (partner) chosen.add(partner);
		}
	}
	const targets = [...chosen].sort((a, b) => a.start - b.start);
	const [absCol, absRow] = NEXT[`${targets[0].absCol ? 1 : 0}${targets[0].absRow ? 1 : 0}`];
	let out = '';
	let at = 0;
	let selEnd = 0;
	for (const ref of targets) {
		out += text.slice(at, ref.start);
		out += render({ ...ref, absCol, absRow });
		selEnd = out.length;
		at = ref.end;
	}
	return { text: out + text.slice(at), selStart: targets[0].start, selEnd };
}
