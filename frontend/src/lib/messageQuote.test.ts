import { describe, expect, test } from 'bun:test';
import { quotedWords, quoteState } from './messageQuote';

describe('a few words of a message, outside the stream', () => {
	test('what a spoiler hides stays hidden, and code keeps its ||', () => {
		expect(quotedWords('it was ||the butler||, in ||the library||')).toBe('it was •••, in •••');
		expect(quotedWords('`a || b || c`')).toBe('`a || b || c`');
		expect(quotedWords('```\nif (a || b || c) go();\n```')).toBe('```\nif (a || b || c) go();\n```');
	});

	test('a block of code can be hidden, and a || beside code or in a formula opens nothing', () => {
		expect(quotedWords('my try: ||```js\nboat || 1\n```|| and yours?')).toBe('my try: ••• and yours?');
		// The way a command writes it: marks around every line.
		expect(quotedWords('||look||\n||```js||\n||boat||\n||```||')).toBe('•••\n•••');
		expect(quotedWords('$a || b$ and ||the butler|| did it')).toBe('$a || b$ and ••• did it');
		const code = '```js\nboat\n``` y ```z```';
		expect(quotedWords(`x || ${code} ||the butler|| did it`)).toBe(`x || ${code} ••• did it`);
	});

	test('a table reads as words, and nothing at all as nothing', () => {
		expect(quotedWords('| Day | What |\n| --- | --- |\n| Friday | Soup |')).toBe('Day · What\nFriday · Soup');
		expect(quotedWords(undefined)).toBe('');
	});

	test('a poll reads as its question', () => {
		expect(quotedWords('```poll\nWhen do we play?\n- Friday\n- Saturday\n```')).toBe('Poll: When do we play?');
	});

	test('a message is asked about before its words are shown', () => {
		const marked = (_message: unknown, own: boolean, room = false) => own || room;
		expect(quoteState({ id: 'm', text: 'hi' }, marked)).toBe('open');
		expect(quoteState({ id: 'm', text: 'hi', isSpoiler: true }, marked)).toBe('covered');
		expect(quoteState({ id: 'm', text: 'hi' }, marked, true)).toBe('covered');
		expect(quoteState({ id: 'm', text: 'wabi-e2ee-v1:{"c":"x"}', isSpoiler: true }, marked)).toBe('sealed');
	});
});
