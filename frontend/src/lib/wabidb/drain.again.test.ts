import { beforeEach, expect, mock, test } from 'bun:test';
import { writable } from 'svelte/store';
import { noteKnowsRepeats } from '$lib/messageDelivery';

// A message that was sent, and whose answer never came, in the queue of a new connection.
let sock: { id: string; connected: boolean; emit: (name: string, payload: unknown) => void };
let sent: unknown[] = [], settled: unknown[] = [], claimed = 0;
let action: Record<string, unknown>;
const rooms = writable<unknown[]>([]);
const payload = { channelId: 'room', clientMessageId: 'c1', text: 'hello' };
mock.module('./index', () => ({ getWabiDB: () => ({
	listQueue: async () => [action], claimMessage: async () => { claimed++; return true; }, markFailed: async () => {}, markSynced: async () => {},
	settleMessageReceipt: async (...args: unknown[]) => { settled.push(args[3]); }
}) }));
mock.module('$lib/socketConnection', () => ({ getSocket: () => sock }));
mock.module('$lib/socket', () => ({ connected: writable(true) }));
mock.module('$lib/groupAccess', () => ({ groupMembership: { realm: () => 'realm', tracks: () => false } }));
mock.module('$lib/messageStore', () => ({ _updateOptimisticMessage: () => {}, _trackMessageDelivery: () => {} }));
mock.module('$lib/channelStore', () => ({ channels: rooms }));
mock.module('$lib/authSession', () => ({ authSessionGeneration: () => 0 }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://wabi.test' }));
const { drainOutboundQueue } = await import('./drain');

beforeEach(() => {
	sent = []; settled = []; claimed = 0; rooms.set([{ id: 'room' }]);
	sock = { id: 's', connected: true, emit: (name, what) => { if (name === 'message') sent.push(what); } };
	action = { id: 'a', scopeId: 'corechat', type: 'send-message', status: 'pending', createdAt: Date.now(), attemptedAt: Date.now() - 60_000, authority: { realm: 'realm' }, payload };
});

test('a server that knows repeats gets the same message once more', async () => {
	noteKnowsRepeats(sock, true);
	await drainOutboundQueue();
	expect(sent).toEqual([payload]);
	expect(settled).toEqual([]);
});

test('an older server does not: its writer reads that nobody knows', async () => {
	noteKnowsRepeats(sock, false);
	await drainOutboundQueue();
	expect(sent).toEqual([]);
	expect(settled).toMatchObject([{ status: 'failed', outcome: 'unknown' }]);
});

test('before the server has said what it can do, the message waits', async () => {
	await drainOutboundQueue();
	expect([sent, settled]).toEqual([[], []]);
});

test('after a day, and in a live room after ten minutes, it is not sent any more', async () => {
	noteKnowsRepeats(sock, true);
	action.attemptedAt = Date.now() - 25 * 3_600_000;
	await drainOutboundQueue();
	action.attemptedAt = Date.now() - 11 * 60_000;
	rooms.set([{ id: 'room', autoDeleteAfter: 'live' }]);
	await drainOutboundQueue();
	expect(sent).toEqual([]);
	expect(settled).toHaveLength(2);
});

test('one that was never sent is still claimed first', async () => {
	noteKnowsRepeats(sock, true);
	delete action.attemptedAt;
	await drainOutboundQueue();
	expect([claimed, sent.length]).toEqual([1, 1]);
});
