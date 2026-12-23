import { expect, test } from 'bun:test';
import { unknownTagsAsText } from './markdown';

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
