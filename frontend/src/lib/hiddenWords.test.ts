/** What stands between ||marks||: how it is drawn, and which of it counts as open for what hangs below a message. */
import { expect, mock, test } from 'bun:test';

// The sanitizer needs a browser. Here it only takes away the tags that a piece may not hold.
mock.module('dompurify', () => ({ default: { sanitize: (html: string, { ALLOWED_TAGS }: { ALLOWED_TAGS: string[] }) =>
	html.replace(/<\/?([a-z]\w*)(?:"[^"]*"|[^">])*>/gi, (tag, name) => (ALLOWED_TAGS.includes(name.toLowerCase()) ? tag : '')) } }));
const { parseMessage } = await import('./markdown');
const { COVER, coversIn, dressCovers, pieceLines, putPieces, shownWords } = await import('./hiddenWords');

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
	expect(parseMessage('||```||\n||boat||\n||```||')).toContain(`${COVER}<pre><code>boat</code></pre></span>`);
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
		['> ||\n> ```\n> boat\n> ```\n> ||', ['```\n> boat\n> ```']],
		['||````\n```\nboat || 1\n```\n````|| ||two||', ['````\n```\nboat || 1\n```\n````', 'two']],
		['```\nlake\n||```\nboat\n```||', ['```\nboat\n```']],
		['||```\nboat || 1||\n\n```\na ||\nb\n``` ||two||', ['```\nboat || 1', 'two']],
		['||```\nboat ||\nlake||\n\nafter', ['```\nboat ||\nlake']],
		['||two||\n```\na ||\nb\n```', ['two']],
		['||```\nboat\n```||\n\n```\na ||\nb\n```', ['```\nboat\n```']],
		// Hidden blocks that nobody ended, and what stands beside them.
		['||```\nboat\n```|| and ||```\nlake||', ['```\nboat\n```', '```\nlake']],
		['||```\nboat||||```\nlake\n```||', ['```\nboat', '```\nlake\n```']],
		['||```\nboat|| after\n||```\nlake||', ['```\nboat', '```\nlake']],
		['||```\nboat|| after\n||\n```\nlake\n```\n||', ['```\nboat', '```\nlake\n```']],
		['||```\nboat||\n\n```\nlake\n```||two||', ['```\nboat', 'two']],
		['||\n```\nboat\n||\n||\n```\nlake\n||', ['```\nboat\n', '```\nlake\n']],
		['||```\nboat|| after\n**look**:||```\nlake\n```||', ['```\nboat', '```\nlake\n```']],
		// The last marks in front of the closing ``` instead of behind them.
		['||```\nboat||```\n\n||two||', ['```\nboat```', 'two']],
		['||```\nboat\n||```\nafter\n||```\nlake\n||```', ['```\nboat\n```', '```\nlake\n```']],
		['||````\nboat\n||````\n\n||two||', ['````\nboat\n````', 'two']],
		['||```\nif (boat || lake)\n||```\nafter ||two||', ['```\nif (boat || lake)\n```', 'two']],
		// Rather too much of it than too little: the code may have || at the end of a line.
		['||```\nif (boat||\n    lake)||\n\n```\nafter\n```\n||two||', ['```\nif (boat||\n    lake)', 'two']],
		['||```\nboat(|| lake)\n||\n\n```\na || b\n```', ['```\nboat(|| lake)\n']],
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
		const at = open.map((one) => one.tag).lastIndexOf(!end && /^(pre|p|ul|ol|blockquote|h[1-6]|hr|table)$/.test(tag) ? 'p' : tag);
		// A link in a link ends the one around it, and a block the paragraph around it.
		if (at >= 0 && (end || tag !== open[at].tag || /^[ap]$/.test(tag))) open.length = at;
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

/** Both ways to draw words: a message, and a page of the wiki, the forum or the journal. */
const MODES: { allowTables?: boolean }[] = [{}, { allowTables: true }];
const blocksIn = (html: string) => [...html.matchAll(/<pre[^>]*><code[^>]*>(.*?)<\/code><\/pre>/gs)].map((block) => words(block[1]));

test('whatever stands around a hidden block of code, it stays under its cover and takes nothing with it', () => {
	const ways = {
		'behind a bullet': '- **Rose**: ||```\nBUTLER\n```||\n- **Lamp**: after',
		'behind a number': '1. Rose: ||```\nBUTLER\n```||\n2. after',
		'behind a bullet in a quote': '> - Rose: ||```\n> BUTLER\n> ```||\n> - after',
		'behind a bullet in a quote, its lines without signs': '> - Rose: ||```\nBUTLER\n```||\n\nafter',
		'with > on its first line alone': '> Rose: ||```\nBUTLER\n```||\n\nafter',
		'with > on its first line and its last': '> Rose: ||```\nBUTLER\n> ```||\n\nafter',
		'with its marks on lines of their own in a quote': '> ||\n> ```\n> BUTLER\n> ```\n> ||\n\nafter',
		'in a long quote': '>>> ||```\nBUTLER\n```||\nafter',
		'behind words in a long quote': '>>> Rose: ||```\nBUTLER\n```||\nafter',
		'right below a bullet': '- Rose\n||```\nBUTLER\n```||\nafter',
		'right below a quote': '> Rose\n||```\nBUTLER\n```||\nafter',
		'right below a table': '| a | b |\n|---|---|\n| c | d |\n||```\nBUTLER\n```||\nafter',
		'in a table': '| a | b |\n|---|---|\n| ||```\nBUTLER\n```|| | after |',
		'in a line with a bar': 'a | b ||```\nBUTLER\n```||\nafter',
		'behind four blanks': 'Rose\n\n    ||```\n    BUTLER\n    ```||\n\nafter',
		'behind four blanks, right below words': 'Rose\n    ||```\n    BUTLER\n    ```||\n\nafter',
		'in a title': '# Rose ||```\nBUTLER\n```||\nafter',
		'in bold words': '**Rose ||```\nBUTLER\n```|| x**\n\nafter',
		'in the words of a link': '[Rose ||```\nBUTLER\n```|| x](https://a.example)\n\nafter',
		'behind what looks like the address of a link': '[Rose]: ||```\nBUTLER\n```||\nafter',
		'in a tag': '<div>\n||```\nBUTLER\n```||\n</div>\n\nafter',
		'in a tag of a paragraph': '<p>||```\nBUTLER\n```||</p>\n\nafter',
		'in a tag of a table': '<table><tr><td>||```\nBUTLER\n```||</td></tr></table>\n\nafter',
		'with four signs': '||````\nBUTLER\n````||\nafter',
		'with four signs at the start and three at the end': '||````\nBUTLER\n```||\nafter',
		'without an end': '||```\nBUTLER||\nafter',
		'without an end, and words behind it': '||```\nBUTLER|| after',
		'without an end, on the line below its marks': 'Rose: ||\n```\nBUTLER||\n\nafter',
		'without an end, its marks on lines of their own': '> ||\n> ```\n> BUTLER\n> ||\n\nafter',
		'without an end, and another block below': '||```\nBUTLER||\n\n```\nboat\n```\nafter',
		'without an end, words behind it, and another block below': '||```\nBUTLER|| after\n\n```\nboat\n```',
		'with its marks before its end': 'after\n||```\nBUTLER||```',
		'below a block without an end': 'after\n```\nboat\n||```\nBUTLER\n```||',
		'with four signs, below a block of four without an end': 'after\n````\nboat\n||````\nBUTLER\n````||',
		'with four signs and three at its end, above a block of four': '||````\nBUTLER\n```||\n\n````\nboat\n````\nafter'
	};
	const seen = MODES.flatMap((options) => Object.entries(ways).map(([way, text]) => {
		const html = parseMessage(text, [], options);
		const left = leftToRead(html);
		return { way: `${way}, in a ${options.allowTables ? 'page' : 'message'}`, covers: coversIn(html), code: blocksIn(html.slice(html.indexOf(COVER)))[0], left: /BUTLER|wabi|data-spoiler|\|\||```/i.exec(left)?.[0] ?? 'nothing', after: words(left.replace(/<pre.*?<\/pre>/gs, '')).includes('after') };
	}));
	expect(seen.filter(({ covers, code, left, after }) => covers !== 1 || code !== 'BUTLER' || left !== 'nothing' || !after)).toEqual([]);
});

test('a hidden block of code stands where the same block stands without its marks', () => {
	const ways = ['BLOCK', 'BLOCK\nafter', 'look: BLOCK nice', 'one\nBLOCK\ntwo', '# look BLOCK\nafter', '-# look BLOCK\nafter', 'BLOCK\n---\nafter',
		'- look: BLOCK\n- after', '- look\n  BLOCK\n  nice\n- after', '1. look\nBLOCK\n2. after', '- - look: BLOCK nice\n- after', '> look: BLOCK\n> after', '> look\nBLOCK\nafter',
		'> - look: BLOCK\n\nafter', '>>> look: BLOCK\nafter', '| a | b |\n|---|---|\n| c | d |\nBLOCK\nafter', '<p>look</p>\n\nBLOCK\n\nafter'];
	for (const options of MODES) for (const way of ways) for (const block of ['```\nboat\n```', '```\nboat```', '````\n```\nboat\n```\n````']) {
		const hidden = parseMessage(way.replace('BLOCK', `||${block}||`), [], options);
		expect({ way, options, html: hidden.replace(`${COVER}<pre>`, '<pre>').replace('</pre></span>', '</pre>') }).toEqual({ way, options, html: parseMessage(way.replace('BLOCK', block), [], options) });
	}
});

test('a block of code takes nothing else for code, whichever signs of a quote or list its lines have', () => {
	const ways: Array<[text: string, code: string]> = [
		['- **Rose**: ```\nboat\n```\n- **Lamp**: after', 'boat'],
		['1. Rose: ```\nboat\n```\n2. after', 'boat'],
		['- Rose: ```\n\nboat\n\nboat\n```\n- after', '\nboat\n\nboat'],
		['- Rose: ```py\nfor one in all:\n    boat\n```\n- after', 'for one in all:\n    boat'],
		['- Rose: ```py\n  for one in all:\n      boat\n  ```\n- after', 'for one in all:\n    boat'],
		['-\tRose: ```\n\tboat\n\t\tboat\n\t```\n-\tafter', 'boat\n    boat'],
		['> - Rose: ```\nboat\n```\n\nafter', 'boat'],
		['> - Rose: ```\n>   boat\n>     boat```\n> - after', 'boat\n  boat'],
		['> Rose: ```\nboat\n```\nafter', 'boat'],
		['> Rose: ```\n> boat\n>\n> > boat\n> ```\nafter', 'boat\n\n&gt; boat'],
		['Rose: ```\n> boat\n> boat```\nafter', '&gt; boat\n&gt; boat'],
		['>>> ```\nboat\n```\nafter', 'boat'],
		['````md\n```js\nboat\n```\n````\nafter', '```js\nboat\n```'],
		['A block begins with `` ``` `` like this:\n```\nboat\n```\nand ends with `` ``` ``, after', 'boat'],
		// how somebody shows others how to hide a block
		['````\n||```\nboat\n```||\n````\nafter', '||```\nboat\n```||'],
		['||two||\n````\n```\nboat\n```\n````\nafter', '```\nboat\n```'],
		['```js\nif (boat ||\n```\nafter ||two||', 'if (boat ||']
	];
	for (const options of MODES) for (const [text, code] of ways) {
		const html = parseMessage(text, [], options);
		expect({ text, options, blocks: blocksIn(html), after: words(html.replace(/<pre.*?<\/pre>/gs, '')).includes('after') }).toEqual({ text, options, blocks: [code], after: true });
	}
	expect(parseMessage(ways[0][0])).toContain('<li><strong>Lamp</strong>: after</li>');
});

test('a message of very many hidden words or blocks of code holds nobody up', () => {
	const start = performance.now();
	expect(coversIn(parseMessage('||a|| '.repeat(3000)))).toBe(3000);
	expect(coversIn(parseMessage('- a: ||```\nb\n```||\n'.repeat(500)))).toBe(500);
	for (const many of ['||```\na||\n', '||```\na\n||```\n', '|| ```\n', 'a ||\n```\n', '`````a````', '``````````', '``a ', '>>>>>>>>```\n']) parseMessage(many.repeat(1500));
	for (const many of ['||```a ', '```a|| ']) parseMessage(many.repeat(3000));
	expect(performance.now() - start).toBeLessThan(6000);
});

test('a place knows which paragraph and which link it stands in, behind a table that has some of its own too', () => {
	// As a browser writes it down once it has put typed tags right.
	const page = (around: string, inside: string) => `<${around}>x <table><tbody><tr><td><${inside}></${inside[0]}></td></tr></tbody></table>&lt;wabi-hidden 0&gt;</${around[0]}>`;
	expect(putPieces(page('p', 'p'), () => '<pre>y</pre>')).toEndWith(`</table></p>${COVER}<pre>y</pre></span><p></p>`);
	expect(putPieces(page('a href="/x"', 'a href="/y"'), (_piece, inLink) => String(inLink))).toEndWith(`</table>${COVER}true</span></a>`);
	expect(putPieces('<p>x</p>&lt;wabi-hidden 0&gt;', () => '<pre>y</pre>')).toBe(`<p>x</p>${COVER}<pre>y</pre></span>`);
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
