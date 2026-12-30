/**
 * How long a text may be. Counted in characters, one for a Thai letter and one for an emoji, the same as on the
 * server (`textCounts` in its capabilities). A server from before that counts bytes, three for each Thai letter.
 */
import { request, type Scope } from './bridge';

export const DOCUMENT_TEXT = 1024 * 1024, SLIDE_TITLE = 2000, SLIDE_BODY = 16_000;
/** All suggested wordings of one document together, in bytes. */
export const SUGGESTED_WORDINGS = 8 * 1024 * 1024;
export type Counts = 'characters' | 'bytes';

const isPair = (text: string, at: number) => (text.charCodeAt(at) & 0xfc00) === 0xd800 && (text.charCodeAt(at + 1) & 0xfc00) === 0xdc00;
const size = (text: string, at: number, counts: Counts) => {
	if (counts === 'characters') return 1;
	const code = text.charCodeAt(at);
	return code < 0x80 ? 1 : code < 0x800 ? 2 : isPair(text, at) ? 4 : 3;
};
/** The part of the text that fits, cut between two characters. */
export function fitting(text: string, limit: number, counts: Counts = 'characters'): string {
	if (text.length * (counts === 'bytes' ? 3 : 1) <= limit) return text;
	let used = 0, at = 0;
	while (at < text.length) {
		used += size(text, at, counts);
		if (used > limit) return text.slice(0, at);
		at += isPair(text, at) ? 2 : 1;
	}
	return text;
}
export function characters(text: string): number {
	let count = 0;
	for (let at = 0; at < text.length; at += isPair(text, at) ? 2 : 1) count++;
	return count;
}
export const bytes = (text: string) => new TextEncoder().encode(text).length;
/** How many characters have to go. */
export function tooMany(text: string, limit: number, counts: Counts = 'characters'): number {
	const fits = fitting(text, limit, counts);
	return fits.length === text.length ? 0 : characters(text.slice(fits.length));
}
/** What somebody typed or pasted into `before`, cut where the limit is reached. What stood there already stays. */
export function typed(before: string, after: string, limit: number): { text: string; caret: number } | null {
	const over = tooMany(after, limit);
	if (!over || characters(after) <= characters(before)) return null;
	let start = 0, end = 0;
	const most = Math.min(before.length, after.length);
	while (start < most && before[start] === after[start]) start++;
	while (end < most - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
	// Not in the middle of an emoji.
	if (start && isPair(after, start - 1)) start--;
	if (end && isPair(after, after.length - end - 1)) end--;
	const added = after.slice(start, after.length - end);
	const kept = fitting(added, Math.max(0, characters(added) - over));
	return { text: after.slice(0, start) + kept + after.slice(after.length - end), caret: start + kept.length };
}
/** Splits a long text into parts that fit, at an empty line, a line end or a space if there is one in the last third. */
export function parts(text: string, limit: number): string[] {
	const all: string[] = [];
	let rest = text;
	while (tooMany(rest, limit)) {
		const fits = fitting(rest, limit);
		const at = ['\n\n', '\n', ' '].map((end) => fits.lastIndexOf(end)).find((found) => found > fits.length * (2 / 3)) ?? fits.length;
		all.push(rest.slice(0, at).trimEnd());
		// The empty lines or the space between two parts go. The indent of the next line stays.
		rest = rest.slice(at).replace(/^(?:(?:[^\S\n]*\n)+| )/, '');
	}
	return [...all, rest];
}

const answers = new Map<string, { until: number; counts: Promise<Counts> }>();
/**
 * Asked only for a text that is long enough to make a difference. Without an answer, and on a server that may
 * get its update any minute, the same question goes out again half a minute later at the earliest.
 */
export function askCounts(scope: Scope): Promise<Counts> {
	const known = answers.get(scope.server);
	if (known && Date.now() < known.until) return known.counts;
	const counts = request<{ textCounts?: unknown }>(scope, '/capabilities').then(({ textCounts }): Counts => textCounts === 'characters' ? 'characters' : 'bytes');
	const answer = { until: Date.now() + 30_000, counts };
	answers.set(scope.server, answer);
	void counts.then((known) => { if (known === 'characters') answer.until = Infinity; }, () => {});
	return counts;
}
