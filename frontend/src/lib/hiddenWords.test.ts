/** What stands between ||marks||: how it is drawn, and which of it counts as open for what hangs below a message. */
import { expect, mock, test } from 'bun:test';

// The sanitizer needs a browser. Here it only takes away the tags that a piece may not hold.
mock.module('dompurify', () => ({ default: { sanitize: (html: string, { ALLOWED_TAGS }: { ALLOWED_TAGS: string[] }) =>
	html.replace(/<\/?([a-z]\w*)(?:"[^"]*"|[^">])*>/gi, (tag, name) => (ALLOWED_TAGS.includes(name.toLowerCase()) ? tag : '')) } }));
const { parseMessage } = await import('./markdown');
const { COVER, coverLines, coversIn, dressCovers, drawnPlace, holdPictures, holdPieces, holdUnderCovers, pieceLines, putPieces, shownWords, takePieces, typedCover, veiled } = await import('./hiddenWords');

const words = (html: string) => html.replace(/<[^>]+>/g, '');

test('a name or a room right after a star or a bar counts, as the server reads it', () => {
	const named = (text: string) => [...parseMessage(text).matchAll(/class="mention-token[^>]*>([^<]*)</g)].map((found) => found[1]);
	expect(named('*@mira waves*')).toEqual(['@mira']);
	expect(named('||@mira did it, ask in #general||')).toEqual(['@mira', '#general']);
	expect(named('|@mira|*#general*')).toEqual(['@mira', '#general']);
	expect(named('mira@home.example, 5@mira, _@mira')).toEqual([]);
	// An address for everybody of a place, and a star that nobody closed.
	expect(named('*@example.com, a|@x.org, *#topic\n2*@mira')).toEqual([]);
	expect(named('**@mira**, *so @kai and *@mira*')).toEqual(['@mira', '@kai', '@mira']);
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
	expect(shownWords(typed, [], () => false).text).toBe(typed);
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

test('a list, a quote and a table stay what they are around hidden blocks of code with || in them', () => {
	const text = '- **Rose**: ||```js\nconst BUTLER = lake || boat;\n```||\n- **Lamp**: in the boathouse\n\n> Somebody said: ||```\nBUTLER = 7;\n```||\n\n'
		+ '| who | key |\n|---|---|\n| Iris | ||```\nBUTLER = 8;\n```|| |\n\n- Open: ```js\nconst lamp = boat || lake;\n```\n- **And this** is no code';
	for (const options of MODES) {
		const html = parseMessage(text, [], options);
		expect({ covers: coversIn(html), items: html.split('<li>').length - 1, code: blocksIn(html) }).toEqual({ covers: 3, items: 4, code: ['const BUTLER = lake || boat;', 'BUTLER = 7;', 'BUTLER = 8;', 'const lamp = boat || lake;'] });
		expect(leftToRead(html)).not.toContain('BUTLER');
	}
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
	const page = (around: string, inside: string) => `<${around}>x <table><tbody><tr><td><${inside}></${inside[0]}></td></tr></tbody></table>${drawnPlace(0)}</${around[0]}>`;
	expect(putPieces(page('p', 'p'), () => '<pre>y</pre>')).toEndWith(`</table></p>${COVER}<pre>y</pre></span><p></p>`);
	expect(putPieces(page('a href="/x"', 'a href="/y"'), (_piece, inLink) => String(inLink))).toEndWith(`</table>${COVER}true</span></a>`);
	expect(putPieces(`<p>x</p>${drawnPlace(0)}`, () => '<pre>y</pre>')).toBe(`<p>x</p>${COVER}<pre>y</pre></span>`);
});

test('a cover says which one it is, and only what can be pressed is a button', () => {
	const html = `<p>${COVER}a</span> ${COVER}b</span></p>`;
	expect(dressCovers(html, 'm"1', (piece) => (piece ? 'open' : 'closed'), 'Show "it"')).toBe(
		'<p><span class="spoiler" data-spoiler="true" data-covers="m&#34;1/0" role="button" tabindex="0" title="Show &#34;it&#34;" aria-label="Show &#34;it&#34;">a</span> '
		+ '<span class="spoiler revealed" data-spoiler="true" data-covers="m&#34;1/1" tabindex="-1">b</span></p>');
	expect(dressCovers(html, 'm', () => 'shown', '')).not.toContain('data-spoiler="true"');
	expect(dressCovers(html, 'm', () => 'covered', '')).not.toContain('role=');
});

test('a cover typed as HTML holds its pictures back too, and only its own', () => {
	const drawn = parseMessage('<span class="spoiler" data-spoiler="true">who <span>was</span> it ![a](/uploads/a.png)</span> ![b](/uploads/b.png)');
	expect(drawn).toContain('data-held-src="/uploads/a.png"');
	expect(drawn).not.toContain(' src="/uploads/a.png"');
	expect(drawn).toContain(' src="/uploads/b.png"');
	// However its tag is written, and neither in an open one nor in one that only sounds like it.
	const picture = '<img src="/a.png">', held = '<img data-held-src="/a.png">';
	expect(holdUnderCovers(`<span data-spoiler="true" class="x spoiler">${picture}<span>${picture}</span>${picture}</span>${picture}`))
		.toBe(`${COVER}${held}<span>${held}</span>${held}</span>${picture}`);
	// One press opens it, with one that stands in it, and brings its pictures and no others.
	const two = holdUnderCovers(`<span class="spoiler">${picture}${COVER}${picture}</span>${picture}</span><span class="spoiler">${picture}</span>`);
	expect(two).toBe(`${COVER}${held}<span>${held}</span>${held}</span>${COVER}${held}</span>`);
	expect(dressCovers(two, 'm', (piece) => (piece ? 'closed' : 'open'), '').split(picture).length - 1).toBe(3);
	// What other attributes say is no class of it.
	for (const tag of ['<span class="spoiler" title="already revealed here">', '<span title="a > b < c" class="spoiler">'])
		expect(holdUnderCovers(`${tag}${picture}</span>`)).toBe(`${COVER}${held}</span>`);
	// An excerpt leaves its words out.
	expect(veiled('it was <span class="spoiler">the <span>old</span> butler</span>, so')).toBe('it was •••, so');
	expect(veiled("it was <SPAN title='x' class=spoiler>the butler")).toBe('it was •••');
	expect(veiled('<span title="a > b < c" class="spoiler">the butler</span>')).toBe('•••');
	expect(typedCover('a <span title="x">plain</span> word')).toBeNull();
	expect(veiled('a <span>plain</span> word')).toBe('a <span>plain</span> word');
	for (const other of ['no-spoiler', 'spoiler revealed']) expect(holdUnderCovers(`<span class="${other}">${picture}</span>`)).toBe(`<span class="${other}">${picture}</span>`);
});

test('a picture under a cover keeps its address where no browser loads it, until the cover opens', () => {
	// What an author writes in the words of a picture is not an address of it.
	const picture = '<img src="/uploads/a.png" alt="my src= src=" title="x > y">';
	const html = putPieces(`<p>${drawnPlace(0)} ${picture} ${drawnPlace(1)}</p>`, () => `<em>see</em> ${picture}`);
	const held = picture.replace(' src="/', ' data-held-src="/');
	expect(html).toBe(`<p>${COVER}<em>see</em> ${held}</span> ${picture} ${COVER}<em>see</em> ${held}</span></p>`);
	const dressed = dressCovers(html, 'm', (piece) => (piece ? 'closed' : 'open'), '');
	expect(dressed.split(picture).length - 1).toBe(2);
	expect(dressed.split(held).length - 1).toBe(1);
	expect(dressed.lastIndexOf(held)).toBeGreaterThan(dressed.lastIndexOf(picture));
	expect(holdPictures(html)).not.toContain('<img src');
	expect(holdPictures(holdPictures(html))).toBe(holdPictures(html));
});

test('a list of what changed knows in every line what is hidden', () => {
	expect(pieceLines('It was ||Rose|| and ||Lamp||\n`a || b || c`\n||```\nthe key\n```|| x\n\nend')).toEqual([
		['It was ', '||Rose||', ' and ', '||Lamp||', ''], ['`a || b || c`'], ['', '||```', ''], ['', 'the key', ''], ['', '```||', ' x'], [''], ['end']
	]);
	expect(pieceLines('a\nb')).toEqual([['a'], ['b']]);
	expect(pieceLines('||a|| <span class="spoiler">Rose\nLamp</span> and ||b||')).toEqual([
		['', '||a||', ' ', '<span class="spoiler">Rose', ''], ['', 'Lamp</span>', ' and ', '||b||', '']
	]);
});

/** What a list shows of each text. The message has a cover for every ••• in it. */
function expectLeft(cases: Array<[text: string, left: string]>): void {
	expect(cases.map(([text]) => ({ text, left: veiled(text), covers: coversIn(parseMessage(text)) })))
		.toEqual(cases.map(([text, left]) => ({ text, left, covers: left.split('•••').length - 1 })));
}
const same = (...texts: string[]): Array<[string, string]> => texts.map((text) => [text, text]);

test('a price beside hidden words does not open them, and a formula keeps its own ||', () => {
	expectLeft([
		['||He paid 5$|| and she paid 6$', '••• and she paid 6$'],
		['||He paid $5|| and she paid 6$ ||to Rose||', '••• and she paid 6$ •••'],
		['||He paid 5$|| and ||she paid 6$||', '••• and •••'],
		['I gave $5 ||to Rose|| and 6$ to the lake', 'I gave $5 ••• and 6$ to the lake'],
		['it was $5 ||for Rose 6$ in all||', 'it was $5 •••'],
		['$5 ||to Rose 6$ and $7 to|| 8$', '$5 ••• 8$'],
		['||it cost 5$$|| and that is $$', '••• and that is $$'],
		['$$ ||a gift|| $$', '$$ ••• $$'],
		['$$ ||```\nboat\n```|| $$', '$$ ••• $$'],
		['||so \\(x|| \\) y', '••• \\) y'],
		['||so \\(x|| \\) y ||z||', '••• \\) y •••'],
		['||so $a || b$ is|| x', '••• x'], ['||$a||b$ and $c||d$||', '•••'],
		['||so $a || b$ is|| and ||he paid $5|| or 6$', '••• and ••• or 6$'],
		['$5 ||$a || b$||', '$5 •••'],
		['$a || b$ and ||two||', '$a || b$ and •••'],
		['$a || b$ and ||two|| or c || d', '$a || b$ and ••• or c || d'],
		['||```\nboat\n```|| so $a || b$', '••• so $a || b$'],
		...same('$a || b$', '$a||b$ or $c||d$', '$$a || b$$ and $a || b$', '\\[ ||x|| \\]', '$$\n||x||_2\n$$')
	]);
});

test('a formula keeps || that can only be its own', () => {
	expectLeft([
		...same('$||x||$', '$$||x||_2 = 1$$', '$a + ||x||^2$', 'so $||x||_2 \\le ||y||_2$ holds'),
		['$||x||_2$ and ||two||', '$||x||_2$ and •••'],
		['$||500||$', '$•••$'], ['$||pumpkin||$', '$•••$'], ['$5||x||$', '$5•••$'], ['$||to Kai||$', '$•••$']
	]);
});

test('a ` for an apostrophe opens no hidden words, and code keeps its own ||', () => {
	expectLeft([
		['||It`s Rose|| and that`s fine', '••• and that`s fine'],
		['It`s ||Rose|| and that`s fine', 'It`s ••• and that`s fine'],
		['||It`s Rose|| and that`s fine, ||really||', '••• and that`s fine, •••'],
		['||It`s Rose|| and ||that`s Kai||', '••• and •••'],
		['||Rose||`s ||sister|| and that`s fine', '•••`s ••• and that`s fine'],
		['||so `a || b` is|| and that`s it', '••• and that`s it'],
		['It`s ||`a || b`||', 'It`s •••'],
		['It`s `a || b` that counts, not ||Rose||', 'It`s `a || b` that counts, not •••'],
		['||run `ls|| then `cd`', '••• then `cd`'],
		["||the `secret' word|| and the `other' one", "••• and the `other' one"],
		// The second one ends a word, or begins some code of its own.
		['||It`s Rose||—the kids` favorite', '•••—the kids` favorite'],
		['It`s ||Rose||, the kids` favorite', 'It`s •••, the kids` favorite'],
		['It`s ||Rose||, type `日本語`', 'It`s •••, type `日本語`'],
		['It`s ||Rose||, type `:wave:`', 'It`s •••, type `:wave:`'],
		['||It`s Rose||—`:wave:`—||`:hug:` Kai|| `--now`', '•••—`:wave:`—••• `--now`'],
		['$a||b$ (||`a || b`||–so', '$a||b$ (•••–so'], ['foo`a||` and ||Rose||', 'foo`a||` and •••'], ['foo`a || b` or bar`a||b||c||d` and ||Rose||', 'foo`a || b` or bar`a||b||c||d` and •••'],
		['||use `a || b` here||', '•••'],
		// No blank stands between words in Thai, nor beside the code in them.
		['||ใช้`a || b`ครับ||', '•••'], ['ใช้`a || b`ครับ ||ความลับ||', 'ใช้`a || b`ครับ •••'],
		...same('it is || so `a || b`', 'the ||= sign, as in `a || b`', 'the ||-operator, as in `a || b`')
	]);
	const html = parseMessage('It`s ||Rose|| and @mira says that`s fine');
	expect(words(html).trim()).toBe('It`s Rose and @mira says that`s fine');
	expect(html).toContain('<span class="mention-token">@mira</span>');
	expect(parseMessage('It`s ||Rose||, type `日本語`')).toContain('<code>日本語</code>');
});

test('words that look like what stands in for code, a formula or hidden words stay words, however many there are', () => {
	const many = (word: string) => Array(10).fill(word).join(' ');
	const code = ['`boat`', ...[0, 1, 2, 3].map((n) => `\`${many(`WABI_CODE_${n}_X`)}\``)].join(' ') + ' ||a||';
	const math = ['$a$', ...[0, 1, 2, 3].map((n) => `$\\text{${many(`WABIMATH${n}X`)}}$`)].join(' ') + ' ||a||';
	for (const text of [code, math]) {
		for (const said of [shownWords(text, [], () => true).text, takePieces(text).text, holdPieces(text).held, pieceLines(text).flat().join('')]) expect(said.length).toBeLessThan(text.length + 40);
		expect(words(parseMessage(text)).split('boat').length).toBeLessThan(3);
		expect(parseMessage(text).length).toBeLessThan(text.length * 60);
	}
	for (const place of ['<wabi-hidden 0>', '&lt;wabi-hidden 0&gt;']) {
		const html = parseMessage(`${place} ||Rose|| ${place}`);
		expect(coversIn(html)).toBe(1);
		expect(words(html).trim()).toBe('&lt;wabi-hidden 0&gt; Rose &lt;wabi-hidden 0&gt;');
	}
	const picked = [{ kind: 'user', targetId: 'mira', label: 'mira', displayText: '@mira', start: 0, end: 5 }] as never[];
	expect(parseMessage('@mira WABI_ENTITY_0_MIRA', picked).match(/data-ref-id/g)).toHaveLength(1);
	// What stands in a formula is what was typed.
	expect(words(parseMessage('$x `a` y$'))).not.toContain('WABI');
});

test('very many signs of a formula that nobody closed hold up no preview', () => {
	const texts = ['\\('.repeat(10000), `\\)${'\\('.repeat(10000)}`, '\\['.repeat(10000), '\\begin{a}'.repeat(2200), '$||$ '.repeat(4000), '`||` '.repeat(4000),
		`${'||\\(||\n'.repeat(4000)}\\)`, `${'||\\[||\n'.repeat(4000)}\\]`].map((text) => `||x|| ${text}`);
	const start = performance.now();
	for (const text of texts) for (let i = 0; i < 6; i++) veiled(text);
	for (let i = 0; i < 40; i++) veiled('\\('.repeat(10000));
	expect(performance.now() - start).toBeLessThan(1500);
});

test('a link to an address that does not open leaves its words as they are, hidden ones under their cover', () => {
	expect(words(parseMessage('[List<String>](docs/a.md)')).trim()).toBe('List&lt;String&gt;');
	expect(parseMessage('[||the butler||](www.example.com)')).toContain(`${COVER}the butler</span>`);
	expect(words(parseMessage('[ask @mira](docs/a.md)')).trim()).toBe('ask @mira');
	expect(parseMessage('[x](docs/a.md)')).not.toContain('<a');
	// A < that begins no tag takes nothing with it.
	expect(words(parseMessage('[if a<b](notes.txt) then stop')).trim()).toBe('if a&lt;b then stop');
	expect(parseMessage('[if a<b, the **plan**](https://a.example) and `c`')).toContain('>if a&lt;b, the <strong>plan</strong></a> and <code>c</code>');
});

test('a formula or a name in the address of a link stays what was typed', () => {
	const href = (html: string) => /href="([^"]*)"/.exec(html)?.[1];
	expect(href(parseMessage('https://example.com/$abc$/page'))).toBe('https://example.com/$abc$/page');
	expect(href(parseMessage('see [the plan](https://example.com/$a&b$)'))).toBe('https://example.com/$a&amp;b$');
	expect(parseMessage('![a $x$ b](https://example.com/a.png)')).toContain('alt="a $x$ b"');
	const picked = [{ kind: 'user', targetId: 'mira', label: 'mira', displayText: '@mira', start: 20, end: 25 }] as never[];
	expect(href(parseMessage('https://example.com/@mira/page', picked))).toBe('https://example.com/@mira/page');
	expect(parseMessage('it is $abc$')).toContain('<wabi-math class="is-coming">abc</wabi-math>');
});

test('words copied out of a covered message keep a cover on every line, and a block of code stays whole', () => {
	expect(coverLines('one ||two||\n\nthree')).toBe('||one two||\n\n||three||');
	const block = '```js\na || b\n\nc\n```';
	expect(coverLines(`look: ${block} so\n\`a || b\` ok`)).toBe(`||look:||\n||${block}||\n||so||\n||\`a || b\` ok||`);
	for (const text of ['one\ntwo ||three||', `look: ${block}\n- so`, '$a || b$ and $c || d$', `||${block}||`]) expect(veiled(`> ${coverLines(text)}\n- Rose`)).not.toMatch(/[a-d]\b|one|two|three|so|look/);
});
