import { describe, expect, test } from 'bun:test';
import { htmlToMarkdown, type PasteNode } from './editor/htmlMarkdown';
import { placeTable, tableFromClipboard, tabRows } from './tablePaste';

const e = (tag: string, children: (PasteNode | string)[] = [], attrs: Record<string, string> = {}): PasteNode => ({
	tag, attrs, children: children.map((child) => (typeof child === 'string' ? { tag: '#text', text: child } : child))
});
const table = (rows: (PasteNode | string)[][], attrs?: Record<string, string>) =>
	e('table', [e('tbody', rows.map((row) => e('tr', row.map((cell) => (typeof cell === 'string' ? e('td', [cell]) : cell)))))], attrs);
const message = (...nodes: (PasteNode | string)[]) => htmlToMarkdown(e('body', nodes), { message: true });

describe('tables copied with their markup', () => {
	test('a spreadsheet: the first row becomes the headings, bold cells stay bold, empty edges go', () => {
		const bold = { style: 'font-weight:bold' };
		const out = message(table([[e('td', ['Item'], bold), e('td', ['Price'], bold), ''], ['Tea', e('td', [e('b', ['40'])], bold), ''], ['', '', '']]));
		expect(out).toEqual({ markdown: '| Item | Price |\n| --- | --- |\n| Tea | **40** |', formatted: true, tables: 1 });
	});
	test('Google Sheets and Google Docs wrap it all in one inline element', () => {
		const cells = table([['a', 'b'], ['1', '2']]);
		expect(message(e('google-sheets-html-origin', [e('style', []), cells])).markdown).toBe('| a | b |\n| --- | --- |\n| 1 | 2 |');
		expect(message(e('b', [e('p', ['Here:']), e('div', [cells]), e('p', ['Done.'])], { style: 'font-weight:normal' })).markdown).toBe('Here:\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nDone.');
	});
	test('merged cells keep the columns in place', () => {
		const out = message(table([[e('td', ['Week'], { colspan: '2' }), 'Room'], [e('td', ['Mon'], { rowspan: '2' }), 'am', 'A'], ['pm', 'B']]));
		expect(out.markdown).toBe('| Week |  | Room |\n| --- | --- | --- |\n| Mon | am | A |\n|  | pm | B |');
	});
	test('a cell is one line, its signs mean themselves, and links leave their words', () => {
		const out = message(table([['a', 'b'], [e('td', [e('p', ['one']), e('p', ['two']), 'x|y', e('br'), '<b> 2*3*4']), e('td', [e('a', ['site'], { href: 'https://x.dev' }), '[1]'])]]));
		expect(out.markdown.split('\n')[2]).toBe('| one two x\\|y \\<b> 2\\*3\\*4 | site[1] |');
	});
	test('prices do not turn into a formula', () => {
		expect(message(table([['a', 'b'], ['$5', '3$']])).markdown).toEndWith('| \\$5 | 3\\$ |');
		expect(message(table([['a', 'b', 'c'], ['C:\\$5', '3$', e('td', [e('code', ['$x'])])]])).markdown).toEndWith('| C:\\\\\\$5 | 3\\$ | `$x` |');
		expect(message(table([['a', 'b'], ['$5', '$6']])).markdown).toEndWith('| $5 | $6 |');
	});
	test('the words around a table come along', () => {
		expect(message(e('p', ['Here:']), table([['a', 'b'], ['1', '2']]), e('p', ['Done.'])).markdown).toBe('Here:\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nDone.');
	});
	test('a table that only lays a page out, one row and one column are no table', () => {
		expect(message(table([[e('td', [table([['a', 'b']])]), 'x'], ['c', 'd']])).tables).toBe(0);
		expect(message(table([['a', 'b'], ['c', 'd']], { role: 'presentation' })).tables).toBe(0);
		expect(message(table([['a', 'b', 'c']])).tables).toBe(0);
		expect(message(table([['a'], ['b']])).tables).toBe(0);
	});
	test('merged cells of a hostile size stop early', () => {
		const huge = { colspan: '100000', rowspan: '100000' };
		const start = performance.now();
		message(table(Array.from({ length: 500 }, () => [e('td', ['x'], huge), e('td', ['y'], huge)])));
		expect(performance.now() - start).toBeLessThan(500);
	});
});

describe('tab-separated text', () => {
	test('rows and columns become a table, quotes and all', () => {
		expect(tabRows('a\t"b ""c""\nd"\r\n1\t\r\n')).toEqual([['a', 'b "c"\nd'], ['1', '']]);
		expect(tableFromClipboard('', 'Item\tPrice\r\nTea\t40\r\n')).toBe('| Item | Price |\n| --- | --- |\n| Tea | 40 |');
		expect(tableFromClipboard('', '\tMon\tTue\nam\tA\tB\npm\tC\tD')).toStartWith('|  | Mon | Tue |');
	});
	test('ordinary text with a tab or a pipe is left alone', () => {
		for (const text of ['hello', 'one\ttwo', 'a\tb\nc', 'a\tb\nc\td\te', '\tif x\n\tgo', 'let a = 1;\t// one\nlet b = 2;\t// two', 'a | b\nc | d', '| a\t| b |\n| --- | --- |\n| 1\t| 2 |']) {
			expect(tableFromClipboard('', text)).toBeNull();
		}
	});
	test('an app that gives markup without a table has the last word', () => {
		expect(tableFromClipboard('<pre>a</pre>', 'a\tb\nc\td')).toBeNull();
	});
});

test('a table stands apart from the words around it', () => {
	expect(placeTable('', 0, 0, 'T')).toBe('T');
	expect(placeTable('look', 4, 4, 'T')).toBe('\n\nT');
	expect(placeTable('look\n', 5, 5, 'T')).toBe('\nT');
	expect(placeTable('look\n\n\nnow', 6, 6, 'T')).toBe('T\n');
	expect(placeTable('ab', 1, 1, 'T')).toBe('\n\nT\n\n');
});
