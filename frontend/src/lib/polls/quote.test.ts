import { expect, mock, test } from 'bun:test';
import { pickedAfter } from '$lib/chatEnhancements';
import { asBlock, isPollMessage, pollSpots } from './block';
import { pollsQuoted } from './quote';

// The sanitizer needs a browser, so it steps aside here.
mock.module('dompurify', () => ({ default: { sanitize: (html: string) => html } }));
const { parseMessage } = await import('$lib/markdown');

const DINNER = asBlock({ question: 'What do we eat?', answers: ['Soup', 'Bread'], one: true, ends: null });

test('a poll becomes a quote with its question and answers, and nobody can vote in it', () => {
	const { text } = pollsQuoted(DINNER);
	expect(text).toBe('> What do we eat?\n> - Soup\n> - Bread');
	expect([pollSpots(text), isPollMessage(text)]).toEqual([[], false]);
	expect(parseMessage(text)).toMatch(/<blockquote>[^]*What do we eat\?[^]*<li>Soup<\/li>[^]*<\/blockquote>/);
});

test('the words around it stay outside of the quote', () => {
	const html = parseMessage(pollsQuoted(`Hey, vote:\n${DINNER}\nUntil eight.`).text);
	expect(html.indexOf('Hey, vote:')).toBeLessThan(html.indexOf('<blockquote>'));
	expect(html.indexOf('Until eight.')).toBeGreaterThan(html.indexOf('</blockquote>'));
});

test('every poll of a message becomes one, also in a list', () => {
	const { text } = pollsQuoted(`${DINNER}\n\n- here:\n\n  ${DINNER.replaceAll('\n', '\n  ')}`);
	expect(isPollMessage(text)).toBe(false);
	expect(parseMessage(text).split('<blockquote>')).toHaveLength(3);
});

test('what is no poll to vote in stays as it is', () => {
	for (const text of ['only the soup', '```poll\nnot one\n```', `> ${DINNER.replaceAll('\n', '\n> ')}`, `\`\`\`\`\n${DINNER}\n\`\`\`\``]) expect(pollsQuoted(text)).toEqual({ text, pieces: [] });
});

test('names that were picked behind it move along', () => {
	const text = `${DINNER}\nAsk @Mira`;
	const at = text.indexOf('@Mira');
	const quoted = pollsQuoted(text);
	const [chip] = pickedAfter([{ kind: 'user', start: at, end: at + 5 }] as never, quoted.pieces);
	expect(quoted.text.slice(chip.start, chip.end)).toBe('@Mira');
});
