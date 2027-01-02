import { afterEach, expect, mock, test } from 'bun:test';

const shown: { title: string; value?: string }[] = [];
mock.module('$lib/ask', () => ({ askText: async (what: { title: string; value?: string }) => (shown.push(what), null) }));
const { copyOrShow } = await import('./copyOrShow');
(await import('$lib/i18n')).initI18n();

const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const give = (value: unknown) => Object.defineProperty(navigator, 'clipboard', { value, configurable: true });
afterEach(() => {
	shown.length = 0;
	if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
	else delete (navigator as { clipboard?: unknown }).clipboard;
});

test('text that cannot be copied is shown, so that nobody presses in vain', async () => {
	const copied: string[] = [];
	give({ writeText: async (text: string) => void copied.push(text) });
	await copyOrShow('tide 14:05', 'Copy text');
	expect(copied).toEqual(['tide 14:05']);
	expect(shown).toEqual([]);

	for (const none of [undefined, { writeText: () => Promise.reject(new Error('refused')) }]) {
		give(none);
		await copyOrShow('tide 14:05', 'Copy text');
	}
	expect(shown.map(({ title, value }) => [title, value])).toEqual([['Copy text', 'tide 14:05'], ['Copy text', 'tide 14:05']]);
});
