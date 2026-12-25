import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixturePeer, FixtureWebSocket, connect, liveTracks, lose, pass, reconnect, settle, speak, type FixtureSocket } from '../../test/callCoreFixture';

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

/** Every way into a direct call that goes through the server. The last one is with an app that agrees no route. */
const relay = { primary: 'wabidb', fallback: null } as const, DM = 'dm:user-1:user-2';
const relayed: Record<string, (socket: FixtureSocket, video?: boolean) => Promise<void>> = {
	'a call I made': async (socket, video = false) => {
		await calling.startCall(socket as never, 'user-2', video, { displayName: 'Ann' });
		calling.beginEstablishedDirectCall();
		await calling.createCallOffer(socket as never, 'user-2', 'Ann', { plan: relay });
	},
	'a call I answered': async (socket, video = false) => {
		calling.incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: video, routes: ['wabidb'] });
		await calling.answerCall(socket as never, 'user-2', video);
	},
	'a call with an older app': async (socket, video = false) => {
		calling.incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: video });
		await calling.answerCall(socket as never, 'user-2', video);
	}
};
/** Something from the other person's app, as the server passes it on. */
const fromAnn = (socket: FixtureSocket, what: object) => socket.receive('wabidb-media', { sessionId: DM, userId: '2', senderSocket: 'ann', kind: 'video', seq: 0, payload: '', ended: true, ...what });
const voice = { kind: 'audio', seq: 9, payload: 'AQID', ended: undefined };
/** Time passes while Ann's app answers when it is asked, as it does also while she is muted. */
async function passWithAnn(socket: FixtureSocket, seconds: number): Promise<void> {
	for (let second = 0, answered = 0; second < seconds; second++) {
		await pass(1);
		const asked = socket.all('wabidb-media').filter(one => one.here === 'ask').length;
		if (asked > answered) { answered = asked; fromAnn(socket, { here: 'yes' }); }
	}
}
/** Whether one page of microphone sound goes out here. */
const hears = (socket: FixtureSocket) => { const before = socket.sent.length; speak(); return socket.sent.slice(before).some(([event, data]) => event === 'wabidb-media' && data.sessionId === DM && data.payload); };
const joins = (socket: FixtureSocket) => socket.all('join-wabidb-call').filter(join => join.sessionId === DM).length;
const call = () => ({ on: get(calling.isInCall), state: get(calling.connectionState), microphones: liveTracks('audio'), cameras: liveTracks('video') });
const over = { on: false, state: 'idle', microphones: 0, cameras: 0 };
const lasting = { on: true, state: 'connected', microphones: 1, cameras: 0 };

describe('a direct call through the server, and a lost connection', () => {
	for (const [what, begin] of Object.entries(relayed)) {
		test(`${what} goes on over the next connection`, async () => {
			const before = connect();
			await begin(before);
			lose(before);
			expect([call(), callSessionManager.list()[0].lifecycle]).toEqual([{ ...lasting, state: 'reconnecting' }, 'reconnecting']);
			await pass(20);
			const socket = await reconnect();
			expect([joins(socket), hears(socket), call(), callSessionManager.list()[0].lifecycle]).toEqual([1, true, lasting, 'connected']);
			// It lasts, and it survives the next change as well.
			await passWithAnn(socket, 120);
			expect(call()).toEqual(lasting);
			const next = await replace(socket);
			expect([joins(next), hears(next), hears(socket), call()]).toEqual([1, true, false, lasting]);
		});
	}

	test('a mute stays a mute', async () => {
		const before = connect();
		await relayed['a call I made'](before);
		calling.toggleMute();
		const socket = await replace(before);
		expect([joins(socket), hears(socket), get(calling.isMuted)]).toEqual([1, false, true]);
		calling.toggleMute();
		await settle();
		expect(hears(socket)).toBe(true);
	});

	test('it is not back in time: said on screen, microphone and camera off', async () => {
		const before = connect();
		await relayed['a call I made'](before, true);
		lose(before);
		await pass(44);
		expect(call().on).toBe(true);
		await pass(2);
		expect([call(), get(callOfflineNotice)]).toEqual([over, 'The call ended: the connection to the server did not come back.']);
		// The other side hears it as soon as there is somebody to say it to.
		const socket = await reconnect();
		expect([joins(socket), socket.all('call-end')]).toEqual([0, [{ participants: ['user-2'] }]]);
	});

	test('the server does not let it in at once: tried again, but not for ever', async () => {
		const before = connect();
		await relayed['a call I answered'](before);
		lose(before);
		const socket = connect();
		socket.refuses = DM;
		await callSocketInitialized(socket as never);
		await pass(10);
		expect(call().on).toBe(true);
		socket.refuses = '';
		await pass(10);
		expect([hears(socket), call()]).toEqual([true, lasting]);

		lose(socket);
		const closed = connect();
		closed.refuses = DM;
		await callSocketInitialized(closed as never);
		await pass(60);
		expect([call(), get(callOfflineNotice), closed.all('call-end')]).toEqual([over, 'The call ended: the connection to the server did not come back.', [{ participants: ['user-2'] }]]);
	});

	test('the connection changes twice in a row: one way through the server, over the last one', async () => {
		const before = connect();
		await relayed['a call I made'](before);
		lose(before);
		const between = connect();
		void callSocketInitialized(between as never);
		await Promise.resolve();
		lose(between);
		const socket = await reconnect();
		await pass(5);
		expect([joins(socket), hears(socket), call()]).toEqual([1, true, lasting]);
	});

	test('hanging up in the gap: nothing comes back', async () => {
		const before = connect();
		await relayed['a call I made'](before);
		lose(before);
		calling.endCall(before as never);
		const socket = await reconnect();
		await pass(60);
		expect([joins(socket), call(), get(callOfflineNotice)]).toEqual([0, over, null]);
	});

	test('the state of the call is lost first and the connection a little later', async () => {
		const before = connect();
		await relayed['a call I made'](before);
		FixtureWebSocket.now!.drop();
		await pass(12);
		const socket = await replace(before);
		await pass(12);
		expect([joins(before), joins(socket), hears(socket), call()]).toEqual([1, 1, true, lasting]);
	});

	test('the way from browser to browser is lost in the gap: through the server when that is back, or the end', async () => {
		for (const back of [true, false]) {
			const before = connect();
			calling.incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: false, routes: ['p2p', 'wabidb'] });
			await calling.answerCall(before as never, 'user-2');
			await calling.handleCallOffer(before as never, 'user-2', 'Ann', { type: 'offer', sdp: '' });
			await settle();
			const peer = FixturePeer.all.at(-1)!;
			peer.becomes('connected');
			lose(before);
			await pass(100); // the two need no server while the direct way is open
			expect(call().state).toBe('connected');
			peer.becomes('failed');
			await pass(20);
			if (back) {
				const socket = await reconnect();
				expect([socket.all('call-route-change'), joins(socket), hears(socket), call()]).toEqual([[{ targetId: 'user-2', route: 'wabidb' }], 1, true, lasting]);
			} else {
				await pass(30);
				expect([call(), get(callOfflineNotice)]).toEqual([over, 'The call ended: the connection to the server did not come back.']);
			}
			calling.cleanupAllConnections();
			await disconnectWabidbCall();
		}
	});

	test('taken from a voice room: the room has the microphone when the call is over', async () => {
		const before = connect();
		await calling.joinVoiceChannel(before as never, 'room');
		await relayed['a call I made'](before, true);
		lose(before);
		await pass(46);
		expect([get(calling.activeCallSessionId), get(calling.callMode), liveTracks('audio'), liveTracks('video')]).toEqual([null, 'channel', 1, 0]);
	});
});
