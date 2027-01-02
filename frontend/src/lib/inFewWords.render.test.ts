/**
 * The places outside the stream that print a few words of a message, server-rendered: the pinned
 * strip, the pinned window, a report, Activity and Following. None of them may show the envelope of a message
 * this device has not opened yet or the words of a spoiler, and a message without words says what
 * it is instead of leaving an empty line.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { registerSvelteServerPlugin } from '../../test/svelteServerPlugin';

registerSvelteServerPlugin();
// Previews in Activity are off until somebody turns them on.
const notificationSettings = await import('$lib/notificationSettings');
mock.module('$lib/notificationSettings', () => ({ ...notificationSettings, isNotificationPreviewEnabled: () => true }));
mock.module('$lib/addonInventory', () => ({ hasAddonCapability: async () => false }));

const i18n = await import('$lib/i18n');
i18n.initI18n();
await i18n.loadAllMessages();
const { render } = await import('svelte/server');
const { get } = await import('svelte/store');
const { E2EE_OBSERVED } = await import('$lib/e2eeEnvelope');
const { NO_KEY_TEXT } = await import('$lib/e2eeUnreadable');
const { inFewWords } = await import('$lib/inFewWords');
const { coverOfAll, uncover } = await import('$lib/spoilers');
const { channels, channelMessages, channelUnreadCounts, currentUser } = await import('$lib/socket');
const { followChannel, unfollowChannel } = await import('$lib/following');
const { followSnapshots, syncFollowedChannelSnapshot } = await import('$lib/followingSnapshots');
const { default: PinnedMessages } = await import('./components/PinnedMessages.svelte');
const { default: PinnedMessagesModal } = await import('./components/PinnedMessagesModal.svelte');
const { default: ReportMessageDialog } = await import('./components/ReportMessageDialog.svelte');
const { default: NotificationsCenter } = await import('./components/NotificationsCenter.svelte');
const { default: FollowingFeed } = await import('./components/FollowingFeed.svelte');

const ENVELOPE = 'wabi-e2ee-v1:{"alg":"A256GCM","c":"cmF3"}';
type Fields = Record<string, unknown>;
const message = (fields: Fields): any => ({ id: 'm-1', user: 'iris', userId: 'user-2', timestamp: 1_700_000_000_000, type: 'text', text: '', isPinned: true, ...fields });

/** What a person sees of the markup: no tags, and not the words only a screen reader says. */
const seen = (html: string) => html
	.replace(/<span class="sr-only[^"]*">[^<]*<\/span>/g, '')
	.replace(/<[^>]*>/g, ' ').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

const strip = (fields: Fields, room = 'room') =>
	seen(render(PinnedMessages as any, { props: { pinnedMessages: [message(fields)], channelId: room } }).body);
const window = (fields: Fields, room = 'room') => {
	channelMessages.set({ [room]: [message(fields)] });
	return seen(render(PinnedMessagesModal as any, { props: { isOpen: true, channelId: room } }).body);
};
const report = (fields: Fields, room = 'room') =>
	seen(render(ReportMessageDialog as any, { props: { visible: true, message: message(fields), channelId: room } }).body);
const activity = (fields: Fields, room = 'talk') => {
	channelMessages.set({ [room]: [message(fields)] });
	channelUnreadCounts.set({ [room]: 1 });
	return seen(render(NotificationsCenter as any, { props: {} }).body);
};
const PLACES = { 'the pinned strip': strip, 'the pinned window': window, 'a report': report, Activity: activity } as const;

beforeAll(() => {
	currentUser.set({ id: 'user-1', dbUserId: 1, username: 'mira', color: '#3366aa', status: 'active' } as any);
	channels.set([
		{ id: 'room', name: 'kitchen', type: 'text', createdAt: 1 },
		{ id: 'finale', name: 'finale', type: 'text', createdAt: 1, forceSpoiler: true },
		{ id: 'talk', name: 'Trip', type: 'group', createdAt: 1 }
	] as any);
});
afterAll(() => { channels.set([]); channelMessages.set({}); channelUnreadCounts.set({}); followSnapshots.set({}); currentUser.set(null); });

for (const [place, show] of Object.entries(PLACES)) {
	describe(place, () => {
		test('a message this device has not opened yet says so', () => {
			const words = show({ text: ENVELOPE, encrypted: true });
			expect(words).not.toContain('wabi-e2ee');
			expect(words).toContain('Opening this message');
		});

		test('a spoiler stays covered, whole or in part', () => {
			const whole = show({ text: 'The butler did it', isSpoiler: true });
			expect(whole).not.toContain('butler');
			expect(whole).toContain('Spoiler');
			expect(show({ text: 'It was ||the butler||, of course' })).toContain('It was •••, of course');
		});

		test('a message without words says what it is', () => {
			// Files sent without words carry a line the app wrote, and the message does not show it either.
			const picture = show({ type: 'file', text: 'Shared: a.png', fileUrl: '/uploads/a.png', fileName: 'a.png' });
			expect(picture).not.toContain('Shared');
			expect(picture).toContain('Image');
			expect(show({ type: 'gif', gifUrl: 'https://example.org/a.gif' })).toContain('GIF');
			const sticker = show({ type: 'emoji', text: ':pals_tea:', emojiName: 'pals_tea', emojiUrl: '/stickers/parcel-pals/tea.webp' });
			expect(sticker).not.toContain('pals_tea');
			expect(sticker).toContain('Sticker');
		});
	});
}

test('a report that sends the words shows exactly them, a spoiler too: the person agrees to it', () => {
	const words = report({ text: 'The butler did it', isSpoiler: true, [E2EE_OBSERVED]: true });
	expect(words).toContain('Reporting sends its decrypted text, shown above');
	expect(words).toContain('The butler did it');
});

test('what Wabi says about a message is not set like the words of whoever wrote it', () => {
	const own = (fields: Fields) => get(inFewWords)(message(fields), 'room').own;
	expect([own({ text: 'Soup at seven' }), own({ text: 'Soup at seven', isSpoiler: true }), own({ text: NO_KEY_TEXT, e2eeUnreadable: 'no-key' })]).toEqual([true, false, false]);
});

test('a message whose words went through the word filter is covered and opened as it was sent', () => {
	const sent = message({ id: 'm-7', text: 'The butler did it', isSpoiler: true });
	const words = () => get(inFewWords)(sent, 'room', 'The ••• did it').words;
	expect(words()).toBe('Spoiler');
	uncover(coverOfAll(sent));
	expect(words()).toBe('The ••• did it');
});

test('files and albums are named by what they are, never by the English line the app put there', () => {
	const words = (fields: Fields) => get(inFewWords)(message(fields), 'room').words;
	const file = (fileName: string) => ({ fileUrl: `/uploads/${fileName}`, fileName });
	const sealed = { attachmentEncryption: { scheme: 'dm-e2ee-v1', iv: 'aXY=', mimeType: 'application/pdf' } };
	expect([
		words({ type: 'file', text: 'Shared: menu.pdf', ...file('menu.pdf') }),
		words({ type: 'file', text: 'Shared: menu.pdf', ...file('menu.pdf'), ...sealed }),
		words({ type: 'file', text: 'Shared 2 files', files: [file('a.png'), file('menu.pdf')] }),
		words({ type: 'file', text: 'Shared 2 photos in album "Trip"', files: [file('a.png'), file('b.png')] }),
		words({ text: 'Opened album "Trip" for this channel. Add images from the Albums tab.' }),
		words({ type: 'file', text: 'Our table', ...file('a.png') })
	]).toEqual(['menu.pdf', 'menu.pdf', '2 files', 'Images', 'Album: Trip', 'Our table']);
});

test('of a channel followed on another server only type and text are known, and a picture there is still a picture', () => {
	const rows = (fields: Fields) => {
		channelMessages.set({});
		channelUnreadCounts.set({});
		followChannel('news', 'https://club.example');
		syncFollowedChannelSnapshot('https://club.example', 'Club', { id: 'news', name: 'news', type: 'text' }, [message(fields)], 1);
		const both = [NotificationsCenter, FollowingFeed].map((page) => seen(render(page as any, { props: {} }).body));
		unfollowChannel('news', 'https://club.example');
		return both;
	};
	for (const [fields, words] of [
		[{ type: 'file', text: 'Shared: dog.png' }, 'Image'],
		[{ type: 'file', text: 'Shared: menu.pdf' }, 'menu.pdf'],
		[{ type: 'file', text: 'Shared 3 files' }, '3 files'],
		[{ type: 'file' }, 'File'],
		[{ type: 'gif' }, 'GIF'],
		[{ type: 'file', text: 'Our table' }, 'Our table']
	] as const) {
		for (const row of rows(fields)) {
			expect(row).toContain(words);
			expect(row).not.toContain('Shared');
		}
	}
	// Somebody's own words stay as they are.
	for (const row of rows({ text: 'Shared: my notes' })) expect(row).toContain('Shared: my notes');
	for (const row of rows({ text: 'It was ||the butler||' })) expect(row).toContain('It was •••');
});

test('a room that hides everything hides its pins too', () => {
	expect(strip({ text: 'The butler did it' }, 'finale')).not.toContain('butler');
	expect(window({ text: 'The butler did it' }, 'finale')).not.toContain('butler');
	expect(report({ text: 'The butler did it' }, 'finale')).not.toContain('butler');
});
