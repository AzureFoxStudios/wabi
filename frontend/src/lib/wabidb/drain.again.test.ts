import { beforeEach, expect, mock, test } from 'bun:test';
import { writable } from 'svelte/store';
import { noteKnowsRepeats } from '$lib/messageDelivery';

// A message that was sent, and whose answer never came, in the queue of a new connection.
let sock: { id: string; connected: boolean; emit: (name: string, payload: unknown) => void };
let sent: any[] = [], settled: any[] = [], failed: unknown[] = [], claimed: unknown[] = [], rows: any[] = [];
let action: Record<string, unknown>, others: Array<Record<string, unknown>> = [];
let group = false;
const rooms = writable<unknown[]>([]);
const payload = { channelId: 'room', clientMessageId: 'c1', text: 'hello' };
mock.module('./index', () => ({ getWabiDB: () => ({
	listQueue: async () => [action, ...others], claimMessage: async (_id: string, sentTo: unknown) => { claimed.push(sentTo); return true; },
	markFailed: async (...args: unknown[]) => { failed.push(args[1]); }, markSynced: async () => {},
	settleMessageReceipt: async (...args: unknown[]) => { settled.push(args[3]); }
}) }));
mock.module('$lib/socketConnection', () => ({ getSocket: () => sock }));
mock.module('$lib/socket', () => ({ connected: writable(true) }));
mock.module('$lib/groupAccess', () => ({ groupMembership: { realm: () => 'realm', tracks: () => group, ready: () => true, revision: () => 'since then' } }));
mock.module('$lib/messageStore', () => ({
	_updateOptimisticMessage: (_room: string, which: (row: any) => boolean, patch: object) => { rows = rows.map((row) => (which(row) ? { ...row, ...patch } : row)); },
	_trackMessageDelivery: () => {}, _tellIfNoRow: () => {},
	_queuedRows: () => rows.filter((row) => row.deliveryState === 'queued').map((row) => ({ channelId: 'room', clientMessageId: row.clientMessageId }))
}));
mock.module('$lib/channelStore', () => ({ channels: rooms }));
mock.module('$lib/authSession', () => ({ authSessionGeneration: () => 0 }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://wabi.test' }));
const { drainOutboundQueue } = await import('./drain');

beforeEach(() => {
	sent = []; settled = []; failed = []; claimed = []; rows = []; others = []; group = false; rooms.set([{ id: 'room' }]);
	sock = { id: 's', connected: true, emit: (name, what) => { if (name === 'message') sent.push(what); } };
	action = { id: 'a', scopeId: 'corechat', type: 'send-message', status: 'pending', createdAt: Date.now(), attemptedAt: Date.now() - 60_000, sentTo: 'run', authority: { realm: 'realm' }, payload };
});

test('a server that knows repeats gets the same message once more', async () => {
	noteKnowsRepeats(sock, 'run');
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

test('before the server has said what it can do, every message waits, also one that was never sent', async () => {
	await drainOutboundQueue();
	delete action.attemptedAt;
	await drainOutboundQueue();
	expect([sent, settled, claimed]).toEqual([[], [], []]);
});

test('one that went to an older server is not sent to the new one', async () => {
	noteKnowsRepeats(sock, 'run');
	delete action.sentTo;
	await drainOutboundQueue();
	expect(sent).toEqual([]);
	expect(settled).toMatchObject([{ outcome: 'unknown' }]);
});

test('the group changed since it was sent: nobody claims that it did not arrive', async () => {
	noteKnowsRepeats(sock, 'run');
	group = true;
	action.authority = { realm: 'realm', membershipRevision: 'before' };
	await drainOutboundQueue();
	expect([sent, failed]).toEqual([[], []]);
	expect(settled).toMatchObject([{ outcome: 'unknown' }]);
	delete action.attemptedAt;
	await drainOutboundQueue();
	expect(failed).toHaveLength(1);
});

test('they go in the order they were written, not in the order they came into the queue', async () => {
	noteKnowsRepeats(sock, 'run');
	const at = Date.now() - 60_000;
	const one = (clientMessageId: string, more: object) => ({ ...action, id: clientMessageId, createdAt: at + 500, payload: { ...payload, clientMessageId }, ...more });
	others = [one('third', { attemptedAt: undefined }), one('second', { attemptedAt: at + 2 })];
	action = one('first', { attemptedAt: at + 1 });
	others.reverse(); [action, others[1]] = [others[1], action];
	await drainOutboundQueue();
	expect(sent.map((each) => each.clientMessageId)).toEqual(['first', 'second', 'third']);
});

test('what another tab has sent does not say "Queued" here for ever', async () => {
	noteKnowsRepeats(sock, 'run');
	rows = [{ clientMessageId: 'c1', deliveryState: 'queued' }, { clientMessageId: 'c2', deliveryState: 'queued' }];
	action.status = 'synced';
	others = [{ ...action, id: 'b', status: 'failed', error: 'Not sent: no', deliveryOutcome: 'rejected', payload: { ...payload, clientMessageId: 'c2' } }];
	await drainOutboundQueue();
	expect(rows).toEqual([{ clientMessageId: 'c1', deliveryState: undefined },
		{ clientMessageId: 'c2', deliveryState: 'failed', deliveryError: 'Not sent: no', deliveryOutcome: 'rejected' }]);
	expect(sent).toEqual([]);
});

test('after a day, and in a live room after ten minutes, it is not sent any more', async () => {
	noteKnowsRepeats(sock, 'run');
	action.attemptedAt = Date.now() - 25 * 3_600_000;
	await drainOutboundQueue();
	action.attemptedAt = Date.now() - 11 * 60_000;
	rooms.set([{ id: 'room', autoDeleteAfter: 'live' }]);
	await drainOutboundQueue();
	expect(sent).toEqual([]);
	expect(settled).toHaveLength(2);
});

test('one that was never sent is still claimed first', async () => {
	noteKnowsRepeats(sock, 'run');
	delete action.attemptedAt;
	await drainOutboundQueue();
	expect([claimed, sent.length]).toEqual([['run'], 1]);
});
