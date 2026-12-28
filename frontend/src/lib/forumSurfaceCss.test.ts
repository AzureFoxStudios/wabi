import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { inEnglish } from './i18n/sourceEnglish';

// Contract: design spec §8.7 (forum list, article, votes, replies, reply dock, new thread), §2
// (rules not boxes, ink primary, words over glyphs, nothing moves under the pointer), §4.6
// (focus), §5.2 (selection grammar) and critiques forum-wiki#1, #2, #5–#9, #11, #13, #14, #19.
// Sources are read as text so a regression fails without a browser. Comments are removed by
// scanning, never by a regex replace over styles or markup.

const readRaw = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const read = (path: string) => inEnglish(readRaw(path));

const channel = read('./components/ForumChannel.svelte');
const row = read('./components/ForumPostRow.svelte');
const reply = read('./components/ForumReply.svelte');
const composer = read('./components/ForumComposer.svelte');
const body = read('./components/ForumBody.svelte');

function withoutComments(source: string, open = '/*', close = '*/'): string {
	let out = '';
	let index = 0;
	while (index < source.length) {
		const start = source.indexOf(open, index);
		if (start < 0) {
			out += source.slice(index);
			break;
		}
		out += source.slice(index, start);
		const end = source.indexOf(close, start + open.length);
		index = end < 0 ? source.length : end + close.length;
	}
	return out;
}

/** The markup part of a Svelte file: no script, no style, no comments. */
function markup(source: string): string {
	let out = withoutComments(source, '<script', '</script>');
	out = withoutComments(out, '<style', '</style>');
	return withoutComments(out, '<!--', '-->');
}

describe('markup: words over glyphs, true labels (§2.6, §9)', () => {
	const sources = { channel, row, reply, composer, body };

	test('no text glyphs, emoji or HTML-entity glyphs in forum chrome (forum-wiki#19)', () => {
		for (const [name, source] of Object.entries(sources)) {
			const html = markup(source);
			for (const glyph of ['▲', '▼', '⋯', '✓', '✕', '✎', '×', '←', '↻', '▶', '•', '\u{1F441}', '\u{1F4C4}']) {
				expect(html.includes(glyph), `${name} renders ${glyph}`).toBe(false);
			}
			expect(html, name).not.toMatch(/&#\d+;|&#x[0-9a-f]+;|&(times|check|larr|rarr|bull);/i);
		}
	});
});
