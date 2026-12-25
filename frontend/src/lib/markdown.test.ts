import { expect, test } from 'bun:test';
import { messageMarked, unknownTagsAsText } from './markdown';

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
