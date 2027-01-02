import { afterEach, describe, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { connect, liveTracks, settle } from '../../test/callCoreFixture';

/** What locks a call, on its way here. It gets lost as long as the test says so, as a browser says it. */
const way = { lost: true, asked: 0 };
const real = { ...await import('./loadLater') };
mock.module('./loadLater', () => ({ ...real, scriptLater: (ask: () => Promise<Record<string, unknown>>, _from: string, take: (file: Record<string, unknown>) => unknown) => real.once(async () => {
	way.asked++;
	if (way.lost) throw new TypeError('Failed to fetch dynamically imported module: https://one.example/_app/immutable/chunks/lock.js');
	return take(await ask());
}) }));

const calling = await import('./calling_impl_core');
const { callLockViews, callOfflineNotice, incomingCall, outgoingCall } = await import('./callingStateStores');
const { toasts } = await import('./toast');
const SAM = 'user-2';
const now = () => ({ rings: get(outgoingCall), inCall: get(calling.isInCall), microphones: liveTracks('audio'), signs: get(callLockViews), toasts: toasts.snapshot().current });
const NOTHING = { rings: null, inCall: false, microphones: 0, signs: {}, toasts: null };

afterEach(() => { calling.cleanupAllConnections(); incomingCall.set(null); callOfflineNotice.set(null); toasts.clear(); way.lost = true; way.asked = 0; });

// The order counts: once it is here, it stays.
describe('what locks a call comes with the first one', () => {
	test('it got lost while it rang, and again with the answer: there is no call, both sides hear it, and nothing is open', async () => {
		const socket = connect();
		incomingCall.set({ userId: SAM, username: 'Sam', isVideoCall: false, routes: ['wabidb'], ringId: 'ring-1', lock: null } as never);
		await settle();
		expect([way.asked, get(callOfflineNotice)]).toEqual([1, null]);
		await expect(calling.answerCall(socket as never, SAM)).rejects.toThrow();
		expect(way.asked).toBe(2);
		expect(socket.sent).toEqual([['call-reject', { callerId: SAM, ringId: 'ring-1', reason: 'could_not_answer' }]]);
		expect([now(), get(incomingCall), get(callOfflineNotice)]).toEqual([NOTHING, null, 'Could not answer the call. Check your connection and try again.']);
	});

	test('the same with the call of a group: while it rang there, and with a call from here', async () => {
		const socket = connect(), { groupMembership } = await import('./groupAccess');
		groupMembership.beginConnection();
		const realm = groupMembership.realm()!;
		groupMembership.apply({ id: 'trip', name: 'Trip', type: 'group', createdAt: 0, ownerId: 'user-1', members: ['user-1', SAM], membershipRevision: '1' } as never, realm);
		groupMembership.finishInit(realm);
		incomingCall.set({ userId: SAM, username: 'Sam', isVideoCall: false, channelId: 'trip', channelName: 'Trip' } as never);
		await settle();
		expect(way.asked).toBe(1);
		incomingCall.set(null);
		await expect(calling.startGroupCall(socket as never, 'trip', 'Trip')).rejects.toThrow();
		expect([way.asked, socket.sent, now(), get(callOfflineNotice)]).toEqual([2, [], NOTHING, 'Could not join the group call. Check your connection and try again.']);
	});

	test('it got lost with a call from here: nobody is rung, and the next try asks for it again', async () => {
		const socket = connect();
		await expect(calling.startCall(socket as never, SAM, false, { displayName: 'Sam' })).rejects.toThrow();
		expect([way.asked, socket.sent, now(), get(callOfflineNotice)]).toEqual([1, [], NOTHING, 'Could not start the call. Check your connection and try again.']);
		way.lost = false;
		await calling.startCall(socket as never, SAM, false, { displayName: 'Sam' });
		expect([way.asked, socket.all('call-initiate').length, get(callOfflineNotice)]).toEqual([2, 1, null]);
		expect(get(callLockViews)).toEqual({ 'direct:user-2': { state: 'open', why: 'no-key-here' } });
	});
});
