import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixtureSocket, pass, settle } from '../../test/callCoreFixture';

const { SocketManager } = await import('./socketConnectionCore');
const { incomingCall } = await import('./callingStateStores');

const manager = new SocketManager() as any;
let made = 0;
/** The app's next connection. `ringsAgain` is what the server says after `init` about calls that still ring. */
async function connection(...ringsAgain: object[]): Promise<FixtureSocket> {
	const socket = new FixtureSocket(`ring-${++made}`);
	manager.destroySocket();
	manager.socketInstance = socket;
	manager.bindStateEventListeners(socket);
	socket.receive('init', { channels: [], users: [], serverMembers: [] });
	for (const ring of ringsAgain) socket.receive('call-incoming', ring);
	await settle();
	return socket;
}
const ann = { userId: 'user-2', username: 'Ann', isVideoCall: false }, bob = { userId: 'user-3', username: 'Bob', isVideoCall: false };
const rings = () => get(incomingCall)?.userId ?? null;

describe('a call rings here', () => {
	beforeEach(() => { jest.useFakeTimers(); });
	afterEach(() => { incomingCall.set(null); jest.useRealTimers(); });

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

	test('a new connection ends it: what happened to the call meanwhile was not heard', async () => {
		const before = await connection();
		before.receive('call-incoming', ann);
		const socket = await connection();
		expect(rings()).toBeNull();
		// This device declined nothing.
		expect([before.all('call-reject'), socket.all('call-reject')]).toEqual([[], []]);
	});

	test('it goes on when the server says after the reconnect that it still rings', async () => {
		const before = await connection();
		before.receive('call-incoming', ann);
		const socket = await connection(ann);
		expect([rings(), socket.all('call-reject')]).toEqual(['user-2', []]);
		// The same connection says hello again: nothing changes.
		socket.receive('init', { channels: [], users: [], serverMembers: [] });
		expect(rings()).toBe('user-2');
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
