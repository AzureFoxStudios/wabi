import { beforeEach, expect, mock, test } from 'bun:test';
import { writable } from 'svelte/store';

const joined: string[] = [];
const locked = new Set<string>();
const channelMessages = writable<Record<string, unknown[]>>({});
const connected = writable(true);
mock.module('./api/channelAccess', () => ({ ensureChannelMembership: async (id: string) => { joined.push(id); if (locked.has(id)) throw new Error('Channel access denied'); } }));
mock.module('./channelStore', () => ({ channels: writable([{ id: 'hall', type: 'text' }, { id: 'kai', type: 'dm' }, { id: 'trip', type: 'group' }, { id: 'tonight', type: 'text', autoDeleteAfter: 'live' }, { id: 'quick', type: 'dm', autoDeleteAfter: 'live' }]) }));
mock.module('./messageStore', () => ({ channelMessages }));
mock.module('./socketConnection', () => ({ connected }));
const { enterToWrite, keepsNoFiles } = await import('./writeElsewhere');

beforeEach(() => { joined.length = 0; locked.clear(); channelMessages.set({}); connected.set(true); });

test('a channel nobody has opened here is entered first, and one that stays shut takes nothing', async () => {
	expect(await enterToWrite('hall')).toBe(true);
	expect(joined).toEqual(['hall']);
	locked.add('hall');
	expect(await enterToWrite('hall')).toBe(false);
});

test('nothing is asked for a private chat, for a room whose messages are here, or without a connection', async () => {
	for (const id of ['kai', 'trip']) expect(await enterToWrite(id)).toBe(true);
	channelMessages.set({ hall: [{ id: 'm1', text: 'hello', type: 'text' }] });
	expect(await enterToWrite('hall')).toBe(true);
	channelMessages.set({});
	connected.set(false);
	expect(await enterToWrite('hall')).toBe(true);
	expect(joined).toEqual([]);
	// Only a message of one's own that is still on its way: that says nothing about the room.
	connected.set(true);
	channelMessages.set({ hall: [{ id: 'optimistic:hall:1:a', text: 'hello', type: 'text', deliveryState: 'sending' }] });
	await enterToWrite('hall');
	expect(joined).toEqual(['hall']);
});

test('a live room takes no files. A private chat does, whatever its time', () => {
	expect(['hall', 'tonight', 'quick', 'gone'].map(keepsNoFiles)).toEqual([false, true, false, false]);
});
