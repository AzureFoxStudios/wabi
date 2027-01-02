import { expect, test } from 'bun:test';
import en from './i18n/locales/en.json';
import es from './i18n/locales/es.json';
import { conversationRowWords, groupRecipientSummary, lastMessageWords, livePresenceForUser, missingDeviceParticipantLabel, missingDeviceParticipantNames } from './dmPresentation';
import type { Translate } from './i18n/translate';
import type { Channel, Message, User } from './socket-types';

const self = { id: 'user-1', dbUserId: 1, username: 'Me' } as User;
const other = { id: 'user-2', dbUserId: 2, username: 'Tim', status: 'active' } as User;

test('DM presence uses the live roster, not the server member snapshot', () => {
	expect(livePresenceForUser(other, [], true)).toBe('offline');
	expect(livePresenceForUser(other, [], false)).toBe('unavailable');
	expect(livePresenceForUser(other, [{ ...other, id: 'socket-2', status: 'away' }], true)).toBe('away');
	expect(livePresenceForUser(other, [{ ...other, status: 'offline' }], true)).toBe('offline');
	expect(livePresenceForUser(null, [other], true)).toBe('unavailable');
});

test('group heading names recipients and omits the current user', () => {
	const group = { id: 'group-1', type: 'group', members: ['user-1', 'user-2', 'user-3'] } as Channel;
	const ana = { id: 'user-3', dbUserId: 3, username: 'Ana' } as User;
	expect(groupRecipientSummary(group, self, [other, ana])).toBe('Tim, Ana');
	expect(groupRecipientSummary({ ...group, members: ['user-1', 'user-4'] }, self, [])).toBe('1 other member');
});

test('missing device IDs become recipient names when the roster knows them', () => {
	expect(missingDeviceParticipantNames([2, 3], [other, { id: 'user-3', username: 'Ana' } as User])).toEqual(['Tim', 'Ana']);
	expect(missingDeviceParticipantNames([4], [other])).toEqual([]);
	expect(missingDeviceParticipantLabel([2, 4], [other])).toBe('Tim, 1 other participant');
});

/** The words of one language file, with the values filled in. */
const speak = (words: object): Translate => (key, options) =>
	Object.entries(options?.values ?? {}).reduce(
		(text, [name, value]) => text.replace(`{${name}}`, String(value)),
		key.split('.').reduce((node: any, part) => node[part], words) as string
	);

test('a row says its members, unread messages and pin in the language of the app', () => {
	const kitchen = { name: 'Equipo', isGroup: true, presence: 'unavailable', memberCount: 3, unread: 2, pinned: true, preview: 'hola' } as const;
	expect(conversationRowWords(kitchen, speak(es))).toEqual({
		preview: '3 miembros · hola',
		ariaLabel: 'Equipo, grupo, 2 sin leer, Conversación fijada, hola'
	});
	expect(conversationRowWords({ ...kitchen, name: 'Tim', isGroup: false, presence: 'away', unread: 0, pinned: false }, speak(en))).toEqual({
		preview: 'hola',
		ariaLabel: 'Tim, Away, hola'
	});
});

test('the last message in a few words: never the envelope, never what a spoiler hides', () => {
	const uncovered = (_what: unknown, marked: boolean, room = false) => marked || room;
	const words = (message: Partial<Message> | null, room = {}) =>
		lastMessageWords(message ? [{ id: 'm', userId: 'user-2', type: 'text', text: '', ...message } as Message] : [], room, self, uncovered, speak(en));
	expect(words({ text: 'soup\n at   seven' })).toBe('soup at seven');
	expect(words({ text: 'soup at seven', userId: 'user-1' })).toBe('You: soup at seven');
	expect(words({ text: 'it was ||the butler||' })).toBe('it was •••');
	expect(words({ text: 'look:\n```flow\ntitle: The harbour\nboat -> pier\n```' })).toBe('look: The harbour');
	expect(words({ text: 'the butler', isSpoiler: true })).toBe('Spoiler');
	expect(words({ text: 'the butler' }, { forceSpoiler: true })).toBe('Spoiler');
	// Encrypted and not opened yet, or it failed a check that opening it repeats.
	expect(words({ text: 'wabi-e2ee-v1:{"c":"x"}', encrypted: true })).toBe('Open to read the latest message');
	expect(words({ text: 'This message failed a check', encrypted: true, e2eeUnreadable: 'failed-check' })).toBe('Open to read the latest message');
	// Opening it would show no more than this.
	expect(words({ text: 'This device doesn’t have the key', encrypted: true, e2eeUnreadable: 'no-key' })).toBe('This device doesn’t have the key');
	// Encrypted and opened on this device: its words, like in the conversation itself.
	expect(words({ text: 'soup at seven', encrypted: true, e2ee: true })).toBe('soup at seven');
	// The big list keeps them out all the same.
	const big = (message: Partial<Message>) => lastMessageWords([{ id: 'm', userId: 'user-2', type: 'text', text: 'soup at seven', ...message } as Message], {}, self, uncovered, speak(en), { hideEncrypted: true });
	expect([big({ encrypted: true, e2ee: true }), big({ encrypted: true, e2ee: true, userId: 'user-1' }), big({})]).toEqual(['Open to read the latest message', 'Open to read the latest message', 'soup at seven']);
	expect(words({ type: 'file', text: 'Shared: menu.pdf', fileName: 'menu.pdf' })).toBe('menu.pdf');
	expect(words({ type: 'file', text: 'Shared 3 files', files: [{}, {}, {}] as Message['files'] })).toBe('3 files');
	expect(words(null)).toBe('No messages yet');
	// What is just being sent is news. One that was refused stands last in its room, and what came after it is.
	const news = (deliveryState: 'sending' | 'failed') => lastMessageWords([
		{ id: 'm', userId: 'user-2', type: 'text', text: 'soup at seven' }, { id: 'optimistic:a', userId: 'user-1', type: 'text', text: 'at eight?', deliveryState }
	] as Message[], {}, self, uncovered, speak(en));
	expect([news('sending'), news('failed')]).toEqual(['You: at eight?', 'soup at seven']);
	expect(lastMessageWords(undefined, {}, self, uncovered, speak(en))).toBe('Open to load the conversation');
});
