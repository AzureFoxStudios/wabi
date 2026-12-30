/** The whole way from the words of a message to what is drawn. The sanitizer needs a browser, so it steps aside here. */
import { expect, mock, test } from 'bun:test';

mock.module('dompurify', () => ({ default: { sanitize: (html: string) => html } }));
const { parseMessage } = await import('./markdown');

const SPOILER = '<span class="spoiler" data-spoiler="true">';

test('|| in code is code, and a spoiler may hold code', () => {
	for (const text of ['`a || b || c`', '```\nif (a || b || c) go()\n```', '```js\nif (a || b || c) go()\n```']) {
		const html = parseMessage(text);
		expect(html).not.toContain('spoiler');
		expect(html.replace(/<[^>]+>/g, '')).toContain('a || b || c');
	}
	expect(parseMessage('it was ||the butler||')).toContain(`${SPOILER}the butler</span>`);
	expect(parseMessage('||`rm -rf`||')).toContain(`${SPOILER}<code>rm -rf</code></span>`);
	// Quotes and previews read it the same way (messageQuote.ts): only what stands on one line can be hidden.
	expect(parseMessage('||```js\nboat\n```||')).not.toContain('spoiler');
});
