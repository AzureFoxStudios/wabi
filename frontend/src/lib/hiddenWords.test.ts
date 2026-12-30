/** What stands between ||marks||: how it is drawn, and which of it counts as open for what hangs below a message. */
import { expect, mock, test } from 'bun:test';

// The sanitizer needs a browser. Here it only takes away the tags that a piece may not hold.
mock.module('dompurify', () => ({ default: { sanitize: (html: string, { ALLOWED_TAGS }: { ALLOWED_TAGS: string[] }) =>
	html.replace(/<\/?([a-z]\w*)(?:"[^"]*"|[^">])*>/gi, (tag, name) => (ALLOWED_TAGS.includes(name.toLowerCase()) ? tag : '')) } }));
const { parseMessage } = await import('./markdown');
const { COVER, coversIn, dressCovers, pieceLines, shownWords } = await import('./hiddenWords');

const words = (html: string) => html.replace(/<[^>]+>/g, '');

test('a name or a room right after a star or a bar counts, as the server reads it', () => {
	const named = (text: string) => [...parseMessage(text).matchAll(/class="mention-token[^>]*>([^<]*)</g)].map((found) => found[1]);
	expect(named('*@mira waves*')).toEqual(['@mira']);
	expect(named('||@mira did it, ask in #general||')).toEqual(['@mira', '#general']);
	expect(named('|@mira|*#general*')).toEqual(['@mira', '#general']);
	expect(named('mira@home.example, 5@mira, _@mira')).toEqual([]);
	expect(parseMessage('*@mira waves*')).toContain('<em><span class="mention-token">@mira</span> waves</em>');
});

test('a code link at the end of hidden words does not open them', () => {
	expect(parseMessage('see ||^c/src/app.ts||')).toContain(`${COVER}<span class="code-reference">src/app.ts</span></span>`);
});

test('a block of code can be hidden, on lines of its own, behind words, in a quote and in a list', () => {
	const ways = [
		'||```js\nboat || 1\n```||', '||\n```js\nboat || 1\n```\n||', 'look: ||```js\nboat || 1\n```|| nice',
		'> ||```js\n> boat || 1\n> ```||', '- ||```js\n  boat || 1\n  ```||', 'one\n||```\nboat || 1```||\ntwo'
	];
	for (const text of ways) {
		const html = parseMessage(text);
		expect(html).toMatch(/<span class="spoiler" data-spoiler="true"><pre[^>]*><code[^>]*>/);
		expect(words(html).split('||')).toHaveLength(2);
		expect(words(html)).toContain('boat || 1');
	}
	// The way a command writes it: marks around every line.
	const lines = parseMessage('||look||\n||```js||\n||boat||\n||```||\n||there||');
	expect(lines.split(COVER)).toHaveLength(4);
	expect(words(lines)).not.toContain('|');
});

test('a block of code holds its own lines and nothing that stands beside it', () => {
	const ways = [
		'look\n```js\nboat || 1\n```\nsee ||it||', 'look\n```\nboat || 1\n``` see ||it||', 'look: ```js\nboat || 1\n``` see ||it||', 'look: ```c++\nboat || 1``` see ||it||',
		'> look: ```js\n> boat || 1\n> ```\n\nsee ||it||', '> look: ```\n> boat || 1``` see ||it||', '>>> look: ```js\nboat || 1\n``` see ||it||',
		'- look\n- ```js\n  boat || 1\n  ```\n- see ||it||', '- look: ```js\n  boat || 1``` see ||it||', 'look: ```js\nboat || 1\n``` and ```js\nboat || 1\n``` see ||it||'
	];
	for (const text of ways) {
		const html = parseMessage(text);
		const blocks = [...html.matchAll(/<pre[^>]*>(.*?)<\/pre>/gs)].map((block) => words(block[1]));
		expect({ text, blocks: [...new Set(blocks)] }).toEqual({ text, blocks: ['boat || 1'] });
		expect(words(html.replace(/<pre.*?<\/pre>/gs, ' ')).replace(/\s+/g, ' ').trim()).toMatch(/^look:?( and)? see it$/);
		expect(html).toContain(`see ${COVER}it</span>`);
	}
});

test('words that look like the place of a block of code stay words', () => {
	const typed = 'WABI_CODE_99\n_X and ||WABI_CODE_7\n_X||, WABI_CODE_0\n_X `a`';
	expect(words(parseMessage(typed)).trim()).toBe('WABI_CODE_99_X and ||WABI_CODE_7_X||, WABI_CODE_0_X a');
	expect(shownWords(typed, [], () => true).text).toContain('WABI_CODE_99\n_X and WABI_CODE_7\n_X, ');
});

test('the words and the drawn message mean the same piece', () => {
	// What `shownWords` hides in each text, or null where the message has other covers than the words have pieces.
	const cases: Array<[text: string, hidden: string[] | null]> = [
		['one ||two|| three ||four||', ['two', 'four']],
		['$a || b$ and ||two||', ['two']],
		['`a || b` and ||two||', ['two']],
		['`a ``` b` ||one|| ``` c ||two||', ['two']],
		['```\na || b\n``` ||two||', ['two']],
		['||```\nboat\n```|| ||two||', ['```\nboat\n```', 'two']],
		['> ||two||\n> ||```\n> boat\n> ```||', ['two', '```\n> boat\n> ```']],
		['||\nboat\n||', []],
		['a || b', []],
		['<span class="spoiler" data-spoiler="true">typed</span> ||two||', null],
		['![||two||](/a.png)', null]
	];
	for (const [text, hidden] of cases) {
		let count = 0;
		const left = shownWords(text, [], (_piece, all) => { count = all; return false; }, '\u0000').text;
		if (hidden === null) { expect(coversIn(parseMessage(text))).not.toBe(count); continue; }
		expect(coversIn(parseMessage(text))).toBe(hidden.length);
		// What is left, with the hidden words in the gaps, is the message without its marks.
		let piece = 0;
		expect(left.replaceAll('\u0000', () => hidden[piece++])).toBe(shownWords(text, [], () => true).text);
		expect(piece).toBe(hidden.length);
	}
	const picked = [{ kind: 'user', targetId: 'mira', label: 'mira', start: 2, end: 7 }, { kind: 'wiki_page', targetId: 'p1', label: 'a || b', start: 10, end: 16 }] as never[];
	expect(shownWords('||@mira|| a || b', picked, () => false)).toEqual({ text: '  a || b', entities: [picked[1]] });
});

/** What is left to read with every cover taken away, as a browser has it: an end tag also ends whatever began after its start. */
function leftToRead(html: string): string {
	const open: { tag: string; cover: boolean }[] = [];
	let left = '';
	for (const [whole, end, tag, said] of html.matchAll(/<(\/?)([a-z]\w*)(?:"[^"]*"|[^">])*>|([^<]+)/g)) {
		const at = open.map((one) => one.tag).lastIndexOf(tag);
		// A link in a link ends the one around it.
		if (at >= 0 && (end || tag === 'a')) open.length = at;
		if (!end && tag && !/^(br|img|hr)$/.test(tag)) open.push({ tag, cover: whole === COVER });
		if (!open.some((one) => one.cover)) left += said ?? whole;
	}
	return left;
}

test('whatever stands around hidden words, all of them stay under the cover', () => {
	const ways = [
		'2*3 ||is 6 and 2*4 is BUTLER||', '**x ||y** BUTLER||', '~~x ||y~~ BUTLER||', '__x ||y__ BUTLER||', '||a *b|| c ||d* BUTLER||',
		'[x ||y](https://a.example) BUTLER||', '[||BUTLER||](https://a.example)', '[||see https://b.example BUTLER||](https://a.example)',
		'![||BUTLER||](https://a.example/a.png) ||y||', '[x](https://a.example "||BUTLER||") ||y||', 'https://a.example||BUTLER||',
		'| a | b |\n|---|---|\n| ||y|BUTLER|| | z |', '```\n||BUTLER||', '```js\n||BUTLER||', 'x\n\n    ||BUTLER||', '`x\n||BUTLER||`'
	];
	for (const options of [{}, { allowTables: true }]) for (const text of ways) {
		const html = parseMessage(text, [], options);
		expect({ text, covers: coversIn(html) > 0, left: /BUTLER|wabi|data-spoiler/i.exec(leftToRead(html))?.[0] }).toEqual({ text, covers: true, left: undefined });
	}
	expect(parseMessage('see https://a.example||z||')).toContain(`>https://a.example</a>${COVER}z</span>`);
	expect(parseMessage('[<name> here](https://a.example)')).toContain('>&lt;name&gt; here</a>');
	// Somebody who writes such a place in their own words gets words.
	expect(words(parseMessage('<wabi-hidden 7> ||z||')).trim()).toBe('&lt;wabi-hidden 7&gt; z');
});

test('a message of very many hidden words holds nobody up', () => {
	const start = performance.now();
	expect(coversIn(parseMessage('||a|| '.repeat(3000)))).toBe(3000);
	expect(performance.now() - start).toBeLessThan(3000);
});

test('a cover says which one it is, and only what can be pressed is a button', () => {
	const html = `<p>${COVER}a</span> ${COVER}b</span></p>`;
	expect(dressCovers(html, 'm"1', (piece) => (piece ? 'open' : 'closed'), 'Show "it"')).toBe(
		'<p><span class="spoiler" data-spoiler="true" data-covers="m&#34;1/0" role="button" tabindex="0" title="Show &#34;it&#34;" aria-label="Show &#34;it&#34;">a</span> '
		+ '<span class="spoiler revealed" data-spoiler="true" data-covers="m&#34;1/1" tabindex="-1">b</span></p>');
	expect(dressCovers(html, 'm', () => 'shown', '')).not.toContain('data-spoiler="true"');
	expect(dressCovers(html, 'm', () => 'covered', '')).not.toContain('role=');
});

test('a list of what changed knows in every line what is hidden', () => {
	expect(pieceLines('It was ||Rose|| and ||Lamp||\n`a || b || c`\n||```\nthe key\n```|| x\n\nend')).toEqual([
		['It was ', '||Rose||', ' and ', '||Lamp||', ''], ['`a || b || c`'], ['', '||```', ''], ['', 'the key', ''], ['', '```||', ' x'], [''], ['end']
	]);
	expect(pieceLines('a\nb')).toEqual([['a'], ['b']]);
});
