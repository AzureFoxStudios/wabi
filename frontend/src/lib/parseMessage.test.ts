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

test('your own name is marked, typed or picked, and everybody counts as you', () => {
	const mine = (text: string, reader: string | undefined, entities: never[] = []) => parseMessage(text, entities, { reader }).includes('mention-token-self');
	expect(mine('hi @ronin', 'Ronin')).toBe(true);
	expect(mine('hi @ronin', 'iris')).toBe(false);
	expect(mine('hi @ronin', undefined)).toBe(false);
	expect(mine('hi @everyone', 'iris')).toBe(true);
	expect(mine('hi @ronin-dev', 'ronin')).toBe(false);
	const picked = [{ kind: 'user', targetId: 'ronin', label: 'ronin', displayText: '@ronin', start: 3, end: 9 }] as never[];
	expect(mine('hi @ronin', 'ronin', picked)).toBe(true);
	expect(mine('hi @ronin', 'iris', picked)).toBe(false);
});
