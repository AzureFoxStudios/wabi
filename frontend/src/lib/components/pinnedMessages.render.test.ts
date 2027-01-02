/** The pinned strip and the pinned window, server-rendered: whose pin it is, and in which words. */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { registerSvelteServerPlugin } from '../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
mock.module('$lib/addonInventory', () => ({ hasAddonCapability: async () => false }));
const i18n = await import('$lib/i18n');
i18n.initI18n();
await i18n.loadAllMessages();
const { render } = await import('svelte/server');
const { channels, channelMessages, currentUser, serverMembers, users } = await import('$lib/socket');
const { default: PinnedMessages } = await import('./PinnedMessages.svelte');
const { default: PinnedMessagesModal } = await import('./PinnedMessagesModal.svelte');

const pin = { id: 'm-1', user: 'iris', userId: 'user-2', timestamp: 1_700_000_000_000, type: 'text', text: 'Soup at seven', isPinned: true } as any;
const strip = () => render(PinnedMessages as any, { props: { pinnedMessages: [pin], channelId: 'dm-1' } }).body;
const window = (props: Record<string, unknown> = {}) => render(PinnedMessagesModal as any, { props: { isOpen: true, channelId: 'dm-1', ...props } }).body;

beforeEach(() => {
	currentUser.set({ id: 'user-1', dbUserId: 1, username: 'mira', color: '#3366aa', status: 'active' } as any);
	channels.set([
		{ id: 'dm-1', name: 'DM', type: 'dm', createdAt: 1 },
		{ id: 'group-1', name: 'Trip', type: 'group', createdAt: 1 },
		{ id: 'room', name: 'kitchen', type: 'text', createdAt: 1 }
	] as any);
	channelMessages.set({ 'dm-1': [pin] });
});
afterEach(async () => {
	channels.set([]); channelMessages.set({}); currentUser.set(null); users.set([]); serverMembers.set([]);
	await i18n.setAppLocale('en');
});

test('a pin keeps the colour of somebody who is not online', () => {
	users.set([]);
	serverMembers.set([{ id: 'user-2', dbUserId: 2, username: 'iris', color: '#aa3366', status: 'offline' }] as any);
	expect(strip()).toMatch(/class="who[^"]*" style="[^"]*--ink:/);
	expect(window()).toMatch(/class="pins-item[^"]*" style="[^"]*--ink:/);
});

test('and of somebody who changed their name since: the account wrote it, not the name', () => {
	serverMembers.set([{ id: 'user-2', dbUserId: 2, username: 'iris the second', color: '#aa3366', status: 'offline' }] as any);
	expect(strip()).toMatch(/class="who[^"]*" style="[^"]*--ink:/);
	expect(window()).toMatch(/class="pins-item[^"]*" style="[^"]*--ink:/);
});

describe('the pinned window of a private chat', () => {
	test('names the person, or the group, without the # of a room', () => {
		expect(window({ name: 'Anna' })).toContain('aria-label="Pinned messages in Anna"');
		channelMessages.set({ 'group-1': [pin] });
		const group = window({ channelId: 'group-1' });
		expect([group.includes('aria-label="Pinned messages in Trip"'), group.includes('#Trip')]).toEqual([true, false]);
	});

	test('without pins it speaks of the conversation, and says how on a phone too', () => {
		channelMessages.set({});
		expect(window({ name: 'Anna' })).toContain('No pinned messages in this conversation');
		expect(window({ name: 'Anna' })).toContain('or hold it on a phone');
	});
});

test('an empty room tells only the people who may pin there how to do it', () => {
	const emptyFor = (highestRole: string) => {
		currentUser.update((me) => ({ ...me!, highestRole }));
		return window({ channelId: 'room' });
	};
	expect(emptyFor('owner')).toContain('Pin message');
	expect(emptyFor('member')).toContain('No pinned messages in this channel');
	expect(emptyFor('member')).not.toContain('Pin message');
});

test('Unpin is said in the language in use, with the name of who wrote it', async () => {
	await i18n.setAppLocale('es');
	expect(window()).toContain('aria-label="Desfijar mensaje de iris"');
	expect(strip()).toContain('aria-label="Desfijar mensaje de iris"');
});
