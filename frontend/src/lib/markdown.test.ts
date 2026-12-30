import { expect, test } from 'bun:test';
import { documentMarked, messageMarked, unknownTagsAsText } from './markdown';

test('what only looks like a tag stays readable, and HTML stays HTML', () => {
	expect(unknownTagsAsText('List<String> of <name>')).toBe('List&lt;String&gt; of &lt;name&gt;');
	expect(unknownTagsAsText('<A href="x">hi</a> <br/>')).toBe('<A href="x">hi</a> <br/>');
	expect(unknownTagsAsText('<image src="x">')).toBe('<image src="x">');
	expect(unknownTagsAsText('<b-c d>e</b-c>')).toBe('&lt;b-c d&gt;e&lt;/b-c&gt;');
});

test('a message of very many brackets holds nobody up', () => {
	const start = performance.now();
	for (const text of ['<b'.repeat(50_000), '<bbbbbbbb'.repeat(12_500), `<${'b'.repeat(100_000)}`]) expect(unknownTagsAsText(text)).toBe(text);
	expect(performance.now() - start).toBeLessThan(500);
});

const render = (text: string) => String(messageMarked.parse(text, { async: false })).trim();

test('-# at the start of a line is subtext, with no blank line needed above it', () => {
	expect(render('-# quiet')).toBe('<small class="md-subtext">quiet</small>');
	expect(render('loud\n-# **quiet**\nloud again')).toBe(
		'<p>loud</p>\n<small class="md-subtext"><strong>quiet</strong></small>\n<p>loud again</p>'
	);
});

test('-# stays as written in mid-line, without its space, and inside code', () => {
	expect(render('a -# b')).toBe('<p>a -# b</p>');
	expect(render('-#tag')).toBe('<p>-#tag</p>');
	expect(render('```\n-# code\n```')).toContain('-# code');
	expect(render('```\n-# code\n```')).not.toContain('md-subtext');
});

test('__words__ underline in chat and stay bold in documents', () => {
	expect(render('__a **b**__')).toBe('<p><u>a <strong>b</strong></u></p>');
	expect(render('snake__case__')).toBe('<p>snake__case__</p>');
	expect(render('`__init__`')).toBe('<p><code>__init__</code></p>');
	expect(String(documentMarked.parse('__a__', { async: false })).trim()).toBe('<p><strong>a</strong></p>');
});

test('>>> quotes the rest of a chat message', () => {
	expect(render('hi\n>>> one\n\ntwo')).toBe('<p>hi</p>\n<blockquote>\n<p>one</p>\n<p>two</p>\n</blockquote>');
});

test('a timestamp shows as a time, and stays as written in code or out of range', () => {
	expect(render('<t:1735100000:D>')).toContain('class="md-timestamp"');
	expect(render('<t:1735100000:D>')).toContain('2024');
	expect(render(`<t:${Math.floor(Date.now() / 1000) + 3 * 86_400 + 60}:R>`)).toContain('in 3 days');
	expect(render('`<t:1735100000>`')).not.toContain('md-timestamp');
	expect(render('<t:9999999999999>')).not.toContain('md-timestamp');
});

test('a long page of short paragraphs holds nobody up', () => {
	const page = '# Title\nwords\n\n'.repeat(12_000);
	for (const parser of [documentMarked, messageMarked]) {
		const start = performance.now();
		parser.parse(page, { async: false });
		expect(performance.now() - start).toBeLessThan(1000);
	}
});

test('small text and the long quote end their own paragraph and are found in later ones', () => {
	expect(render('a\n\nb\n-# c\n\nd')).toBe('<p>a</p>\n<p>b</p>\n<small class="md-subtext">c</small>\n<p>d</p>');
	expect(render('a\n\nb\n>>> c\n\nd')).toBe('<p>a</p>\n<p>b</p>\n<blockquote>\n<p>c</p>\n<p>d</p>\n</blockquote>');
});

test('code without a language shows an entity as it was typed', () => {
	expect(render('```\n&lt;b&gt; &amp;\n```')).toBe('<pre><code>&amp;lt;b&amp;gt; &amp;amp;</code></pre>');
	expect(render('```nolang\n<b> &amp;\n```')).toBe('<pre><code>&lt;b&gt; &amp;amp;</code></pre>');
});
