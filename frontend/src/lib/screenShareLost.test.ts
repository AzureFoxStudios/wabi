/** A screen that is shown in a private call, and a line that breaks: nobody may be left with its last picture, or show a screen that nobody sees. */
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { get } from 'svelte/store';
import { connect, FixturePeer, FixtureTrack, liveTracks, lose, reconnect, settle, type FixtureSocket } from '../../test/callCoreFixture';
import { picturesOverTheServer } from '../../test/picturesOverTheServer';
import * as toast from './toast';

const calling = await import('./calling_impl_core');
const { disconnectWabidbCall } = await import('./callingWabidb');
const { brokenShare } = await import('./callingScreenShare');
const { callSocketDisconnected } = await import('./callSocketLifecycle');

const said = spyOn(toast, 'showToast').mockImplementation(() => {});
afterAll(() => said.mockRestore());
afterEach(async () => {
	calling.cleanupAllConnections();
	await disconnectWabidbCall();
	await reconnect(); // takes what a test has left to be said
	FixturePeer.all = [];
});

/** A private call with Ann, from browser to browser. */
async function straight(): Promise<FixtureSocket> {
	const socket = connect();
	calling.incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: false, routes: ['p2p'] });
	await calling.answerCall(socket as never, 'user-2', false);
	await calling.handleCallOffer(socket as never, 'user-2', 'Ann', { type: 'offer', sdp: '' });
	await settle();
	FixturePeer.all.at(-1)!.becomes('connected');
	return socket;
}
/** The own screen on its way to Ann: its connection, and the name the server knows it by. */
async function share(socket: FixtureSocket) {
	await calling.startScreenShare(socket as never);
	const { requestId } = socket.all('start-screen-share').at(-1);
	await calling.createScreenShareOffer(socket as never, 'user-2', requestId);
	const way = FixturePeer.all.at(-1)!;
	way.becomes('connected');
	return { way, requestId };
}
/** Ann's screen here. */
async function watch(socket: FixtureSocket): Promise<FixturePeer> {
	await calling.handleScreenShareOffer(socket as never, 'user-2', 'Ann', { type: 'offer', sdp: '' }, undefined, 'hers');
	const way = FixturePeer.all.at(-1) as any, track = new FixtureTrack('video');
	way.ontrack({ track, streams: [new MediaStream([track as never])] });
	way.becomes('connected');
	return way;
}
const over = (socket: FixtureSocket) => socket.all('stop-screen-share');
const shown = () => get(calling.screenShares).map(({ userId }) => userId);

describe('the connection to the server breaks while a screen is shown', () => {
	test('from browser to browser: the other side hears that it is over with the next connection, and only then', async () => {
		const first = await straight(), { requestId } = await share(first);
		lose(first);
		await settle();
		const socket = await reconnect();
		expect(over(socket)).toEqual([{ requestId, targetUserId: 'user-2' }]);
		lose(socket);
		expect(over(await reconnect())).toEqual([]);
	});

	test('somebody who signs out, or hangs up meanwhile, leaves nothing to say about the screen', async () => {
		for (const end of [
			(socket: FixtureSocket) => { callSocketDisconnected(socket as never); socket.disconnect(); calling.cleanupAllConnections(); },
			(socket: FixtureSocket) => { calling.endCall(socket as never); lose(socket); }
		]) {
			const socket = await straight();
			await share(socket);
			end(socket);
			await settle();
			expect(over(await reconnect())).toEqual([]);
			calling.cleanupAllConnections();
		}
	});

	describe('through the server', () => {
		afterAll(picturesOverTheServer());
		/** Which pictures this side says are off, in the order it says so. */
		const off = (socket: FixtureSocket) => socket.all('wabidb-media').filter(({ kind, ended, source }) => kind === 'video' && ended && source).map(({ source }) => source);
		async function relayed(): Promise<FixtureSocket> {
			const socket = connect();
			calling.incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: true, routes: ['wabidb'] });
			await calling.answerCall(socket as never, 'user-2', true);
			await settle();
			await calling.startScreenShare(socket as never);
			expect([get(calling.isSharing), get(calling.isVideoOff), off(socket)]).toEqual([true, false, []]);
			return socket;
		}

		test('the other side hears that the screen did not come back with the call; the camera did', async () => {
			lose(await relayed());
			expect(off(await reconnect())).toEqual(['screen']);
		});

		test('a camera that was switched off in the gap is off for the other side too', async () => {
			lose(await relayed());
			await calling.toggleVideo();
			expect(off(await reconnect())).toEqual(['camera', 'screen']);
		});
	});
});

describe('the connection of the screen itself breaks, and the call goes on', () => {
	test('for good: whoever shows it is told and can share it again, and the other side hears that it is over', async () => {
		const socket = await straight(), { way, requestId } = await share(socket);
		way.becomes('disconnected');
		expect([get(calling.isSharing), get(brokenShare), over(socket)]).toEqual([true, null, []]); // that often heals by itself
		way.becomes('failed');
		expect([get(calling.isSharing), get(brokenShare), over(socket), liveTracks('video')]).toEqual([false, 'again', [{ requestId, targetUserId: 'user-2' }], 0]);
	});

	test('for good: nobody is left with its last picture', async () => {
		const way = await watch(await straight());
		way.becomes('disconnected');
		expect(shown()).toEqual(['user-2']);
		way.becomes('failed');
		expect(shown()).toEqual([]);
	});

	test('the call does not say that it has failed', async () => {
		const socket = await straight(), out = (await share(socket)).way, back = await watch(socket);
		for (const way of [out, back]) for (const state of ['disconnected', 'failed']) {
			way.becomes(state);
			expect(get(calling.connectionState)).toBe('connected');
		}
	});
});
