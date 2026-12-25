import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixtureSocket, pass, settle } from '../../test/callCoreFixture';

const { SocketManager } = await import('./socketConnectionCore');
const { incomingCall, activeCallSessionId } = await import('./callingStateStores');

const manager = new SocketManager() as any;
let made = 0;
/** The app's next connection. In `init` the server says what still rings; an older one says nothing about it. */
async function connection(ringing?: object[]): Promise<FixtureSocket> {
	const socket = new FixtureSocket(`ring-${++made}`);
	manager.destroySocket();
	manager.socketInstance = socket;
	manager.bindStateEventListeners(socket);
	socket.receive('init', { channels: [], users: [], serverMembers: [], ringing });
	await settle();
	return socket;
}
const ann = { userId: 'user-2', username: 'Ann', isVideoCall: false }, bob = { userId: 'user-3', username: 'Bob', isVideoCall: false };
const rings = () => get(incomingCall)?.userId ?? null;

describe('a call rings here', () => {
	beforeEach(() => { jest.useFakeTimers(); });
	afterEach(() => { incomingCall.set(null); activeCallSessionId.set(null); jest.useRealTimers(); });

	test('it stops by itself when nothing is heard of the caller any more', async () => {
		const socket = await connection();
		socket.receive('call-incoming', ann);
		await pass(40); // the caller gives up after 30 s; that is not this limit
		expect(rings()).toBe('user-2');
		await pass(10);
		expect(rings()).toBeNull();
		// The next caller is not told "busy", and has the whole time.
		socket.receive('call-incoming', bob);
		await pass(40);
		expect([rings(), socket.all('call-reject')]).toEqual(['user-3', []]);
	});

	test('a new connection, and the call is over meanwhile: it stops at once', async () => {
		const before = await connection([]);
		before.receive('call-incoming', ann);
		const socket = await connection([]);
		expect(rings()).toBeNull();
		// This device declined nothing.
		expect([before.all('call-reject'), socket.all('call-reject')]).toEqual([[], []]);
	});

	test('a new connection, and the call still rings: it rings on without a break', async () => {
		const before = await connection([]);
		before.receive('call-incoming', ann);
		const heard: (string | null)[] = [];
		const stop = incomingCall.subscribe(ring => heard.push(ring && `${ring.userId}:${ring.isVideoCall}`));
		const socket = await connection([bob, ann]);
		stop();
		// The ringtone starts anew only for another call.
		expect(new Set(heard)).toEqual(new Set(['user-2:false']));
		expect([before.all('call-reject'), socket.all('call-reject')]).toEqual([[], []]);
	});

	test('a new connection to an older server, which does not say what rings: the limit ends it', async () => {
		const before = await connection();
		before.receive('call-incoming', ann);
		await pass(20);
		const socket = await connection();
		expect(rings()).toBe('user-2');
		await pass(24);
		expect(rings()).toBe('user-2');
		await pass(2);
		expect([rings(), socket.all('call-reject')]).toEqual([null, []]);
	});

	test('an app that is opened while it rings joins in, with the whole call', async () => {
		await connection([{ ...ann, isVideoCall: true, routes: ['wabidb', 'p2p'] }]);
		expect(get(incomingCall)).toEqual({ userId: 'user-2', username: 'Ann', isVideoCall: true, channelId: undefined, channelName: undefined, routes: ['wabidb', 'p2p'] });
		await pass(46);
		expect(rings()).toBeNull();
		await connection([{ ...ann, channelId: 'ch_trip', channelName: 'Trip' }]);
		expect([get(incomingCall)?.channelId, get(incomingCall)?.channelName]).toEqual(['ch_trip', 'Trip']);
		// A group this app does not know is not offered.
		await connection([{ ...ann, channelId: 'group-unknown', channelName: 'Unknown' }]);
		expect(rings()).toBeNull();
	});

	test('a device in a call keeps still, or the call would end that it just answered', async () => {
		activeCallSessionId.set('dm:user-1:user-2');
		const socket = await connection([ann]);
		expect([rings(), socket.all('call-reject')]).toEqual([null, []]);
	});

	test('the same person rings once more: that ring counts, and nobody else gets through', async () => {
		const socket = await connection();
		socket.receive('call-incoming', ann);
		await pass(30);
		socket.receive('call-incoming', { ...ann, isVideoCall: true });
		expect([get(incomingCall)?.isVideoCall, socket.all('call-reject')]).toEqual([true, []]);
		await pass(30);
		expect(rings()).toBe('user-2');
		socket.receive('call-incoming', bob);
		expect(socket.all('call-reject')).toEqual([{ callerId: 'user-3', reason: 'busy' }]);
	});
});
