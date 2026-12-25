import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixturePeer, connect, liveTracks, lose, pass, reconnect, settle, type FixtureSocket } from '../../test/callCoreFixture';

const calling = await import('./calling_impl_core');
const { disconnectWabidbCall } = await import('./callingWabidb');
const { callSessionManager } = await import('./callSessionManager');
const { callOfflineNotice } = await import('./callingStateStores');
const { callSocketInitialized } = await import('./callSocketLifecycle');

beforeEach(() => { jest.useFakeTimers(); });
afterEach(async () => {
	calling.cleanupAllConnections();
	await disconnectWabidbCall();
	FixturePeer.all = [];
	jest.useRealTimers();
});

const replace = async (socket: FixtureSocket, uri?: string) => { lose(socket); return reconnect(uri); };
const ring = async (socket: FixtureSocket) => { await calling.startCall(socket as never, 'user-2', false, { displayName: 'Ann' }); await settle(); };

describe('the caller gives up', () => {
	test('over the connection that works by then', async () => {
		const before = connect();
		await ring(before);
		const socket = await replace(before);
		await pass(31);
		expect([get(calling.outgoingCall), liveTracks('audio')]).toEqual([null, 0]);
		expect(socket.all('call-cancel')).toEqual([{ targetUserId: 'user-2' }]);
	});

	test('or presses the button: the same', async () => {
		const before = connect();
		await ring(before);
		const socket = await replace(before);
		calling.cancelOutgoingCall(before as never);
		expect(socket.all('call-cancel')).toEqual([{ targetUserId: 'user-2' }]);
	});

	test('while nothing is connected: said once, right after the reconnect', async () => {
		const before = connect();
		await ring(before);
		await pass(25);
		lose(before);
		await pass(10);
		expect(get(calling.outgoingCall)).toBeNull();
		const socket = await reconnect();
		expect(socket.all('call-cancel')).toEqual([{ targetUserId: 'user-2' }]);
		expect((await replace(socket)).all('call-cancel')).toEqual([]);
	});

	test('and calls again before the server has said hello: that call is not cancelled', async () => {
		const before = connect();
		await ring(before);
		lose(before);
		calling.cancelOutgoingCall(before as never);
		const socket = connect(); // connected, no hello yet
		await ring(socket);
		await callSocketInitialized(socket as never);
		expect(socket.sent.map(([event]) => event).filter(event => /call-(initiate|cancel|end)/.test(event))).toEqual(['call-cancel', 'call-end', 'call-initiate']);
	});

	test('another server hears nothing of it, and nobody hears it much later', async () => {
		for (const [minutes, uri] of [[0, 'https://two.example'], [2, undefined]] as const) {
			const before = connect();
			await ring(before);
			lose(before);
			calling.cancelOutgoingCall(before as never);
			await pass(minutes * 60);
			expect((await reconnect(uri)).all('call-cancel')).toEqual([]);
			await reconnect(); // whatever is left of it goes here
		}
	});
});

test('hanging up while nothing is connected is said right after the reconnect', async () => {
	const before = connect();
	await calling.answerCall(before as never, 'user-2', false, { localDisplayName: 'Me' });
	lose(before);
	calling.endCall(before as never);
	expect(liveTracks('audio')).toBe(0);
	expect((await reconnect()).all('call-end')).toEqual([{ participants: ['user-2'] }]);
});

test('an answer goes out over the connection that works by then', async () => {
	const before = connect();
	calling.incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: false, routes: ['p2p'] });
	const answer = calling.answerCall(before as never, 'user-2', false);
	lose(before);
	const socket = connect();
	await answer;
	expect(socket.all('call-answer')).toEqual([{ callerId: 'user-2', isVideoCall: false, route: 'p2p', fallback: null }]);
});

test('an answer that nothing can carry ends here, with the microphone off', async () => {
	const socket = connect();
	calling.incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: false, routes: ['p2p'] });
	const answer = calling.answerCall(socket as never, 'user-2', false);
	lose(socket);
	await expect(answer).rejects.toThrow();
	expect([liveTracks('audio'), get(calling.isInCall), callSessionManager.list()]).toEqual([0, false, []]);
	expect(get(callOfflineNotice)).toContain('Could not answer the call');
	expect(get(calling.incomingCall)).toBeNull();
});
