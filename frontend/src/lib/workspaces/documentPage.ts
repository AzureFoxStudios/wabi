/**
 * The Documents page's reading aids (design contract §8.8): CONTENTS (the document's headings,
 * two tiers under its title), FACTS (Words, Reading, Edited, Format) and the meta line's
 * "Started …" date. Pure functions over the document's text, so the page is tested without a
 * browser. Headings inside fenced code are not headings.
 */
import { buildWikiOutline, type OutlineEntry } from '$lib/wikiReading';

export interface DocumentHeading {
	/** Where the heading's line starts in the text (the outline jumps here). */
	offset: number;
	level: number;
	text: string;
}

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;

/** The Markdown headings of `text`, in reading order; none for other formats. */
export function documentHeadings(text: string, format: string): DocumentHeading[] {
	if (format !== 'markdown') return [];
	const headings: DocumentHeading[] = [];
	let fence: string | null = null;
	let offset = 0;
	for (const line of text.split('\n')) {
		const fenceMatch = FENCE.exec(line);
		if (fence !== null) {
			if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) fence = null;
		} else if (fenceMatch) {
			fence = fenceMatch[1];
		} else {
			const match = HEADING.exec(line);
			const words = match ? stripInline(match[2]) : '';
			if (match && words) headings.push({ offset, level: match[1].length, text: words });
		}
		offset += line.length + 1;
	}
	return headings;
}

/** Heading words without their inline markers (`**`, `_`, backticks, link syntax). */
function stripInline(words: string): string {
	let text = words;
	let previous = '';
	// One pattern per pass, repeated until the text stops changing (nested links unwrap too).
	while (text !== previous) {
		previous = text;
		text = text.replace(/\[([^\]\n]*)\]\([^)\s]*\)/, '$1');
	}
	return text.split('').filter((char) => char !== '*' && char !== '_' && char !== '`').join('').trim();
}

/** The outline below the title: two tiers at most, ids are the headings' offsets. */
export function documentOutline(headings: readonly DocumentHeading[]): OutlineEntry[] {
	return buildWikiOutline(headings.map((heading) => ({ id: String(heading.offset), level: heading.level, text: heading.text })));
}

/** The heading the caret is under: the last one starting at or before it (-1: above them all). */
export function currentHeading(headings: readonly DocumentHeading[], caret: number): number {
	let current = -1;
	for (let index = 0; index < headings.length; index += 1) {
		if (headings[index].offset <= caret) current = index;
		else break;
	}
	return current;
}

/** Words as a reader counts them: runs of letters or digits (Markdown markers are not words). */
export function wordCount(text: string): number {
	// Thai, Chinese and their neighbours put no spaces between words, so there the browser says where one ends.
	const joined = text.match(UNSPACED);
	let count = 0;
	if (joined && 'Segmenter' in Intl) {
		words ??= new Intl.Segmenter(undefined, { granularity: 'word' });
		for (const run of joined) for (const { isWordLike } of words.segment(run)) if (isWordLike) count += 1;
		text = text.replace(UNSPACED, ' ');
	}
	return count + (text.match(/[\p{Letter}\p{Number}][\p{Letter}\p{Mark}\p{Number}'’-]*/gu)?.length ?? 0);
}
let words: Intl.Segmenter | undefined;
/** Extensions, because the long sound in コーヒー belongs to two scripts. */
const UNSPACED = /[\p{Script_Extensions=Thai}\p{Script_Extensions=Lao}\p{Script_Extensions=Khmer}\p{Script_Extensions=Myanmar}\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}]+/gu;

const FORMAT_WORDS: Readonly<Record<string, string>> = { markdown: 'Markdown', text: 'Plain text', html: 'HTML', code: 'Code' };

export interface DocumentFacts {
	words: string;
	/** Nothing to read is null, never 0. */
	minutes: number | null;
	edited: string;
	format: string;
}

/**
 * FACTS: Words, Reading (about 230 words a minute), Edited (a time today, else a date) and
 * Format. An empty document reads "—", never "0 min".
 */
export function documentFacts(text: string, format: string, editedAt: number, now: number = Date.now(), locale?: string): DocumentFacts {
	const words = wordCount(text);
	const edited = new Date(editedAt);
	const sameDay = edited.toDateString() === new Date(now).toDateString();
	return {
		words: new Intl.NumberFormat(locale).format(words),
		minutes: words === 0 ? null : Math.max(1, Math.round(words / 230)),
		edited: sameDay
			? new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(edited)
			: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }).format(edited),
		format: FORMAT_WORDS[format] ?? format
	};
}

/** "Saturday 19 September" (with the year when it is not this year). */
export function startedOn(createdAt: number, now: number = Date.now(), locale?: string): string {
	const date = new Date(createdAt);
	const thisYear = date.getFullYear() === new Date(now).getFullYear();
	const words = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', ...(thisYear ? {} : { year: 'numeric' }) }).format(date);
	return words.replaceAll(',', '');
}
