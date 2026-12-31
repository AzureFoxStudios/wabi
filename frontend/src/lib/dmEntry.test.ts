import { describe, expect, test } from 'bun:test';
import type { Channel, User } from './socket-types';
import { awaitDmCreation, awaitDmDeletion, resolveDmEntry } from './dmEntry';

function user(id: string, dbUserId?: number): User {
	return {
		id,
		dbUserId,
		username: `user-${dbUserId ?? id}`,
		color: '#98D8C8',
		status: 'offline'
	} as User;
}

describe('resolveDmEntry', () => {
	test('reuses an existing DM without creating a duplicate', async () => {
		const target = user('socket-target', 22);
		const existing = {
			id: 'dm-existing',
			name: 'DM with target',
			type: 'dm',
			createdAt: 1,
			members: ['user-11', 'user-22'],
			otherUser: target,
			minRole: 'member'
		} as Channel;
		let createCalls = 0;

		const result = await resolveDmEntry({
			channels: [existing],
			target,
			createDm: async () => {
				createCalls += 1;
				return { ok: true, channelId: 'dm-duplicate' };
			}
		});

		expect(result).toEqual({ ok: true, channelId: 'dm-existing', existing: true });
		expect(createCalls).toBe(0);
	});

	test('creates a DM with the stable directory identity for an offline member', async () => {
		const target = user('stale-socket-id', 42);
		let requestedTarget = '';

		const result = await resolveDmEntry({
			channels: [],
			target,
			createDm: async (targetId) => {
				requestedTarget = targetId;
				return { ok: true, channelId: 'dm-created' };
			}
		});

		expect(requestedTarget).toBe('user-42');
		expect(result).toEqual({ ok: true, channelId: 'dm-created', existing: false });
	});

	test('returns creation failures without inventing a channel', async () => {
		const result = await resolveDmEntry({
			channels: [],
			target: user('guest-target'),
			createDm: async () => ({ ok: false, error: 'DMs disabled' })
		});

		expect(result).toEqual({ ok: false, error: 'DMs disabled' });
	});
});

function fakeSocket() {
	const handlers = new Map<string, Set<(p: unknown) => void>>();
	const emitted: Array<[string, unknown]> = [];
	return {
		emitted,
		listeners: () => [...handlers.values()].reduce((n, set) => n + set.size, 0),
		on: (e: string, h: (p: unknown) => void) => {
			(handlers.get(e) ?? handlers.set(e, new Set()).get(e)!).add(h);
		},
		off: (e: string, h: (p: unknown) => void) => {
			handlers.get(e)?.delete(h);
		},
		emit: (e: string, p: unknown) => {
			emitted.push([e, p]);
		},
		fire: (e: string, p: unknown) => {
			for (const h of [...(handlers.get(e) ?? [])]) h(p);
		}
	};
}

describe('delete DM refusal', () => {
	test('a refused delete reports the server error instead of succeeding silently', async () => {
		const sock = fakeSocket();
		const pending = awaitDmDeletion(sock, 'dm-user-1-user-2');
		expect(sock.emitted).toEqual([['delete-dm', { channelId: 'dm-user-1-user-2' }]]);
		sock.fire('dm-deleted', { channelId: 'dm-other' }); // ignored: other DM
		sock.fire('dm-error', { channelId: 'dm-other', error: 'unrelated' }); // ignored: other DM
		sock.fire('dm-error', { channelId: 'dm-user-1-user-2', error: 'You are timed out in this channel' });
		expect(await pending).toEqual({ ok: false, error: 'You are timed out in this channel' });
		expect(sock.listeners()).toBe(0);
	});

	test('only dm-deleted for this DM counts as success', async () => {
		const sock = fakeSocket();
		const pending = awaitDmDeletion(sock, 'dm-user-1-user-2');
		sock.fire('dm-deleted', { channelId: 'dm-user-1-user-2' });
		expect(await pending).toEqual({ ok: true });
		expect(sock.listeners()).toBe(0);
	});

	test('no answer is a failure, not a delete', async () => {
		const sock = fakeSocket();
		const result = await awaitDmDeletion(sock, 'dm-user-1-user-2', 5);
		expect(result).toMatchObject({ ok: false, unanswered: true });
		expect(sock.listeners()).toBe(0);
	});
});

describe('create DM answers', () => {
	test('a failed delete of another DM does not abandon the pending create', async () => {
		const sock = fakeSocket();
		const pending = awaitDmCreation(sock, 'user-12');
		expect(sock.emitted).toEqual([['create-dm', { targetUserId: 'user-12' }]]);
		sock.fire('dm-error', { error: 'Failed to delete DM', channelId: 'dm-user-1-user-3' });
		sock.fire('dm-error', { error: 'Channel access denied', channelId: 'general' });
		sock.fire('dm-created', { channelId: 'dm-user-1-user-12', otherUser: { id: 'user-12' } });
		expect(await pending).toEqual({ ok: true, channelId: 'dm-user-1-user-12', channel: undefined });
		expect(sock.listeners()).toBe(0);
	});

	test('an error for a DM whose id only contains the target as a substring is ignored', async () => {
		const sock = fakeSocket();
		const pending = awaitDmCreation(sock, 'user-12');
		sock.fire('dm-error', { error: 'Failed to delete DM', channelId: 'dm-user-1-user-123' });
		sock.fire('dm-error', { error: 'Failed to delete DM', channelId: 'dm-user-112-user-2' });
		sock.fire('dm-created', { channelId: 'dm-user-1-user-12', otherUser: { id: 'user-12' } });
		expect(await pending).toEqual({ ok: true, channelId: 'dm-user-1-user-12', channel: undefined });
	});

	test('a dm-created for a DM whose id only contains the target as a substring is ignored', async () => {
		const sock = fakeSocket();
		const pending = awaitDmCreation(sock, 'user-12');
		// Another in-flight create (user-123) answers first.
		sock.fire('dm-created', {
			channelId: 'dm-user-1-user-123',
			channel: { id: 'dm-user-1-user-123', members: ['user-1', 'user-123'], otherUser: { id: 'user-123' } },
			otherUser: { id: 'user-123' }
		});
		// The requester's id contains the target's: still not this pair.
		sock.fire('dm-created', { channelId: 'dm-user-123-user-7', otherUser: { id: 'user-7' } });
		sock.fire('dm-created', { channelId: 'dm-user-112-user-2' });
		expect(sock.listeners()).toBe(2);
		sock.fire('dm-created', { channelId: 'dm-user-1-user-12', otherUser: { id: 'user-12' } });
		expect(await pending).toEqual({ ok: true, channelId: 'dm-user-1-user-12', channel: undefined });
		expect(sock.listeners()).toBe(0);
	});

	test('a create refusal without a channel id still settles the request', async () => {
		const sock = fakeSocket();
		const pending = awaitDmCreation(sock, 'user-12');
		sock.fire('dm-error', { error: 'Guests cannot create DMs' });
		expect(await pending).toEqual({ ok: false, error: 'Guests cannot create DMs', channelId: undefined });
		expect(sock.listeners()).toBe(0);
	});

	test("a refusal for this pair's DM settles with that DM id", async () => {
		const sock = fakeSocket();
		const pending = awaitDmCreation(sock, '12');
		sock.fire('dm-error', { error: 'Failed to open DM', channelId: 'dm-user-12-user-3' });
		expect(await pending).toEqual({ ok: false, error: 'Failed to open DM', channelId: 'dm-user-12-user-3' });
		expect(sock.listeners()).toBe(0);
	});

	test('no answer keeps the existing timeout text', async () => {
		const sock = fakeSocket();
		expect(await awaitDmCreation(sock, 'user-12', 5)).toEqual({ ok: false, error: 'Timed out starting DM' });
		expect(sock.listeners()).toBe(0);
	});
});
