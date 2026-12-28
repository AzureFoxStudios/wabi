import { expect, test } from 'bun:test';
import { documentMarked, messageMarked } from './markdown';
import { outsideTables, readTable, tablesAsText } from './messageTables';

const chat = (text: string) => String(messageMarked.parse(text, { async: false })).trim();
const TABLE = '| Feature | Uses |\n|---|--:|\n| **Workroom** | 3 |';

test('a table in a message is a table, in a box that scrolls', () => {
	expect(chat(TABLE)).toBe('<span class="md-table"><table><thead><tr><th>Feature</th><th class="md-end">Uses</th></tr></thead>'
		+ '<tbody><tr><td><strong>Workroom</strong></td><td class="md-end">3</td></tr></tbody></table></span>');
	expect(chat('a|b\n-|-')).toContain('<th>b</th>');
	expect(chat('a|b\n-|-\nwords that go on for a while|x')).toContain('<td class="md-words">');
});

test('words right above and right under a table stay words', () => {
	const html = chat(`I want you on this:\n${TABLE}\nwhat do you think?`);
	expect(html).toStartWith('<p>I want you on this:</p>\n<span class="md-table">');
	expect(html).toEndWith('</span>\n<p>what do you think?</p>');
});

test('text that only holds a pipe or dashes is no table', () => {
	for (const text of ['a | b', 'a | b\nc | d', 'this | that\n---', 'one | two\n| --- |', 'cat x | grep y\n-- | --\nz'.replace('-- | --', '== | =='), '```\na | b\n--|--\n```', '`a | b`\n\\--|--']) {
		expect(chat(text)).not.toContain('<table');
	}
});

test('a wiki page draws its tables as before', () => {
	const html = String(documentMarked.parse(TABLE, { async: false }));
	expect(html).toContain('<table>');
	expect(html).not.toContain('md-table');
});

test('a few characters cannot ask for very many cells, and holding nobody up', () => {
	const wide = (columns: number, rows: number) => `${'a|'.repeat(columns)}b\n${'-|'.repeat(columns)}-\n${'|\n'.repeat(rows)}`;
	const start = performance.now();
	for (const text of [wide(2000, 4000), wide(60, 60), wide(25, 25).repeat(40), wide(10, 2).repeat(400), '|'.repeat(20_000), '|-'.repeat(10_000), `|\n${'|-'.repeat(9_000)}`, 'a|b\n-|-\n'.repeat(2_000), 'a|b\n'.repeat(5_000)]) {
		expect(chat(text).split(/<t[hd]/).length).toBeLessThanOrEqual(3001);
	}
	expect(performance.now() - start).toBeLessThan(2500);
	expect(chat(wide(60, 60))).toStartWith('<pre><code>a|a|');
	// What was refused in one message says nothing about the next.
	messageMarked.parse(TABLE);
	expect(chat(`${'a|b|c\n-|-|-\n'}${'1|2|3\n'.repeat(400)}`)).toContain('<table');
});

test('previews read a table as words', () => {
	expect(tablesAsText(`Look:\n${TABLE}\nnice one`)).toBe('Look:\nFeature · Uses\n**Workroom** · 3\nnice one');
	expect(tablesAsText('a | b\n--|--\nx \\| y |')).toBe('a · b\nx | y');
	expect(tablesAsText('a | b')).toBe('a | b');
	expect(outsideTables(`hi\n${TABLE}\nyou`)).toBe('hi\n\nyou');
	expect(readTable(TABLE)).toEqual({ end: TABLE.length, columns: 2, rows: 1, pipes: 9 });
});
