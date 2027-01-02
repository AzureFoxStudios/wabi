import { expect, mock, test } from 'bun:test';
import { writable } from 'svelte/store';

// What a guest left waiting. They have no account, so only the address says which server it is for.
const HERE = 'https://a.test';
const sock = { id: 's', connected: true, emit: (name: string, payload: unknown) => { sent.push([name, payload]); } };
const sent: unknown[] = [], synced: unknown[] = [], touched: unknown[] = [];
const reaction = (id: string, server?: string) => ({ id, scopeId: 'corechat', type: 'add-reaction', status: 'pending', createdAt: 1, server, payload: { channelId: 'ch_1', messageId: id } });
mock.module('./index', () => ({ getWabiDB: () => ({
	listQueue: async () => [reaction('here', HERE), reaction('elsewhere', 'https://b.test'), reaction('nobody knows')],
	markSynced: async (id: string) => { synced.push(id); }, markFailed: async (id: string) => { touched.push(id); }
}) }));
mock.module('$lib/socketConnection', () => ({ getSocket: () => sock }));
mock.module('$lib/socket', () => ({ connected: writable(true) }));
mock.module('$lib/groupAccess', () => ({ groupMembership: { realm: () => null, tracks: () => false, ready: () => false, revision: () => null } }));
mock.module('$lib/messageStore', () => ({ _updateOptimisticMessage: () => {}, _trackMessageDelivery: () => {}, _tellIfNoRow: () => {}, _queuedRows: () => [] }));
mock.module('$lib/channelStore', () => ({ channels: writable([]) }));
mock.module('$lib/authSession', () => ({ authSessionGeneration: () => 0 }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => HERE }));
const { drainOutboundQueue } = await import('./drain');

test('what a guest left waiting goes out on the server it was meant for, and nowhere else', async () => {
	await drainOutboundQueue();
	expect(sent).toEqual([['add-emoji-reaction', { channelId: 'ch_1', messageId: 'here' }]]);
	// Nobody can tell where the last one belongs, so it does not wait for ever.
	expect([synced, touched]).toEqual([['here'], ['nobody knows']]);
});
