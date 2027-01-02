/** What a notification says of a message, and when a message calls somebody by name. */
import { beforeEach, expect, mock, test } from 'bun:test';
import { readable } from 'svelte/store';

mock.module('$app/environment', () => ({ browser: true }));
mock.module('./i18n', () => ({ _: readable((key: string) => (key === 'messages.spoiler' ? 'Spoiler' : key)) }));
mock.module('./branding', () => ({ brandName: 'Wabi' }));
mock.module('./tauri-platform', () => ({ isTauriRuntime: () => true }));
const notify = mock(async (_title: string, _body: string) => true);
mock.module('./tauri-notifications', () => ({ sendTauriNotification: notify, requestTauriNotificationPermission: async () => true }));
mock.module('./notificationSettings', () => ({
	getNotificationSound: () => 'none', getNotificationVolume: () => 0,
	getNotificationSquelchSettings: () => ({ suppressEveryoneHere: false, suppressRoleMentions: false }),
	areNotificationsEnabled: () => true, isNotificationPreviewEnabled: () => true,
	getCallRingtoneMode: () => 'none', getCallRingtoneCustomAudio: () => null,
	getStoredCustomSynthRingtonePreset: () => null, getCallRingtoneVolume: () => 0
}));
mock.module('./notificationAudio', () => ({ playNotificationSound: () => {}, playCallRingtone: () => {} }));
Object.defineProperty(globalThis, 'window', { value: {}, configurable: true });
Object.defineProperty(globalThis, 'document', { value: { hidden: true }, configurable: true });
const { messageMentionsUser, showNotification } = await import('./notificationDisplay');

beforeEach(() => notify.mockClear());
const says = (message: Record<string, unknown>): string => {
	notify.mockClear();
	showNotification({ id: 'm1', user: 'Ada', type: 'text', ...message } as never, false);
	return notify.mock.calls[0]?.[1] ?? '';
};

test('hidden words stay hidden in a notification', () => {
	expect(says({ text: 'it was ||the butler||, `a || b`' })).toBe('it was •••, `a || b`');
	for (const message of [{ text: 'the butler did it' }, { text: 'Shared: butler.pdf', type: 'file', fileName: 'butler.pdf' }]) {
		expect(says({ ...message, isSpoiler: true })).toBe('Spoiler');
	}
	expect(says({ text: 'wabi-e2ee-v1:{"a":1}' })).toBe('New message');
	expect(says({ text: 'hello there' })).toBe('hello there');
});

test('a name right after a star or a bar calls that person, and a longer name calls somebody else', () => {
	const calls = (text: string, name = 'mira') => messageMentionsUser({ text } as never, name);
	for (const text of ['*@mira waves*', '||@mira did it||', '|@Mira|', '(@mira)', 'hi @mira.', '@mira']) expect(calls(text)).toBe(true);
	for (const text of ['me@mira', '5@mira', '_@mira', '@mira-lee', '@mira.lee', '@mirabel']) expect(calls(text)).toBe(false);
});

test('an @ inside an address calls nobody, and one beside it does', () => {
	const calls = (text: string) => messageMentionsUser({ text } as never, 'mira');
	for (const text of ['https://example.org/@everyone', 'see https://example.org/(@mira)', 'www.example.org/*@mira', 'HTTP://example.org/@here now', '[x](https://example.org/|@mira)']) expect(calls(text)).toBe(false);
	for (const text of ['https://example.org/ @mira', '@everyone https://example.org', 'www.example.org\n@mira', 'awww.@here']) expect(calls(text)).toBe(true);
});
