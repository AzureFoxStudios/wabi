import { expect, mock, test } from 'bun:test';
import { readable } from 'svelte/store';

mock.module('$app/environment', () => ({ browser: false, building: false, dev: false }));
mock.module('$lib/i18n', () => ({ _: readable((key: string) => key) }));
const { readDetachedPanel } = await import('./detachedPanels');

// Regression: /detached?panel=channel:x&name=anything showed "anything" as the channel's name.
test('the address says which channel, never what it is called', () => {
	const read = readDetachedPanel(new URL('https://app.example/detached?panel=channel:pay-here&server=https://a.example&name=announcements'));
	expect(read?.panel.id).toBe('channel:pay-here');
	expect(read?.panel.component).toBe('channel-chat');
	expect(read?.panel.label).toBe('chat_header.channel_word');
	expect(readDetachedPanel(new URL('https://app.example/detached?panel=users'))?.panel.label).toBe('People');
	expect(readDetachedPanel(new URL('https://app.example/detached?panel=calls'))).toBeNull();
});
