import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixturePeer, connect, keys, liveTracks, settle, speak, type FixtureSocket } from '../../test/callCoreFixture';
import { device, settled } from './callLock/testCall';
import type { CallIdentity } from './callLock/callKeys';
import { CallLock, type LockView } from './callLock/callLock';
import type { Piece } from './callLock/callPieces';
import { LockedWire } from './callLock/lockedWire';

const { SocketManager } = await import('./socketConnectionCore');
const calling = await import('./calling_impl_core');
const { disconnectWabidbCall } = await import('./callingWabidb');
const { answerLock, lockFor, takesFrom } = await import('./callLocks');
const { WabidbVideoLane } = await import('./wabidbVideoLane');
const { callLockViews, callOfflineNotice, incomingCall, outgoingCall } = await import('./callingStateStores');
const { applyRemoteRecordingPresence, directCallRecordingParticipants, recordsHere } = await import('./callRecordingPresence');

const SAM = 'user-2', CALL = 'direct:user-2', SESSION = 'dm:user-1:user-2';
const KEPT = 'wabi.calls.locked:https://one.example|1';
const view = () => get(callLockViews)[CALL];
const media = (socket: FixtureSocket) => socket.all('wabidb-media');
const voices = (socket: FixtureSocket) => media(socket).filter((piece) => piece.kind === 'audio');
const last = <One>(list: One[]): One => list.at(-1)!;
const overTheWire = <Words>(words: Words): Words => JSON.parse(JSON.stringify(words));
/** Until the app and the keys have nothing to do any more. */
const quiet = async () => { for (let turn = 0; turn < 4; turn++) { await settle(); await settled(); } };

/** Sam's app. The server passes everything on, both ways. */
class Sam {
	readonly views: LockView[] = [];
	readonly records: boolean[] = [];
	readonly heard: Piece[] = [];
	readonly lock: CallLock;
	readonly wire: LockedWire;
	passes = (piece: any): any => piece;
	constructor(private readonly socket: FixtureSocket, part: 'caller' | 'called', identity: CallIdentity) {
		this.lock = new CallLock(SESSION, SAM, 'user-1', part, { identity: Promise.resolve(identity), lockedBefore: false, show: (one) => { this.views.push(one); }, recording: (on) => { this.records.push(on); } });
		const listeners = new Set<(piece: Piece) => void>();
		this.wire = new LockedWire({ id: 'socket-sam', connected: true, on: (_: string, listener: any) => listeners.add(listener), off: (_: string, listener: any) => listeners.delete(listener),
			emit: (_: string, piece: any) => { const passed = this.passes(piece); if (passed) socket.receive('wabidb-media', { ...JSON.parse(JSON.stringify(passed)), userId: '2', senderSocket: 'socket-sam' }); } }, this.lock);
		this.wire.on('wabidb-media', (piece: Piece) => this.heard.push(piece));
		const emit = socket.emit.bind(socket);
		socket.emit = (event, data) => {
			emit(event, data);
			if (event === 'wabidb-media') for (const listener of listeners) listener({ ...JSON.parse(JSON.stringify(data)), userId: '1', senderSocket: socket.id });
			return socket;
		};
	}
	says(text: string): void { this.wire.emit('wabidb-media', { sessionId: SESSION, kind: 'audio', seq: 5, payload: btoa(text) }); }
}

const SERVER_WAY = { primary: 'wabidb', fallback: 'p2p' } as const;
/** This side rings, and Sam answers over the server. null: his app knows nothing of a lock. */
async function rings(socket: FixtureSocket, sam: Sam | null): Promise<void> {
	await calling.startCall(socket as never, SAM, false, { displayName: 'Sam' });
	await sam?.lock.met(socket.all('call-initiate')[0].lock);
	sam?.lock.ready();
	calling.beginEstablishedDirectCall();
	await calling.createCallOffer(socket as never, SAM, 'Sam', { plan: SERVER_WAY, lock: sam && await sam.lock.card() });
	await quiet();
}

beforeEach(async () => { keys.device = await device('mine'); });
afterEach(async () => {
	calling.cleanupAllConnections();
	await disconnectWabidbCall();
	callOfflineNotice.set(null);
	incomingCall.set(null);
	recordsHere(null, 'one');
	recordsHere(null, 'two');
	localStorage.removeItem(KEPT);
	FixturePeer.all = [];
	keys.device = null;
});

describe('a call of two over the server', () => {
	test('is locked before the first word, and only as long as it lasts', async () => {
		const socket = connect(), sam = new Sam(socket, 'called', await device('sams'));
		await rings(socket, sam);
		expect([view(), sam.lock.view]).toEqual([{ state: 'locked' }, { state: 'locked' }]);
		speak();
		await quiet();
		const mine = voices(socket);
		expect(mine.length).toBeGreaterThan(0);
		for (const piece of mine) expect(piece).toMatchObject({ lock: 1 });
		// The pictures have words of their own, from the first moment.
		expect(sam.heard.some(({ kind }) => kind === 'video')).toBe(true);
		for (const piece of media(socket)) expect(piece.lock).toBeTruthy();
		expect(JSON.parse(socket.all('call-initiate')[0].lock)).toMatchObject({ hello: { device: 'mine' } });
		expect(sam.heard.filter(({ kind, payload }) => kind === 'audio' && payload === btoa('\x01\x02\x03')).length).toBe(mine.length);
		expect(sam.views.concat(view()).some(({ state }) => state === 'open' || state === 'ask')).toBe(false);
		expect(JSON.parse(localStorage.getItem(KEPT)!)).toEqual([SAM]);

		calling.endCall(socket as never);
		expect(sam.heard.at(-1)).toMatchObject({ here: 'gone' });
		await quiet();
		expect([get(callLockViews), liveTracks('audio')]).toEqual([{}, 0]);
	});

	test('answering: with what the ring brought, and the answer brings it back', async () => {
		const socket = connect(), sam = new Sam(socket, 'caller', await device('sams'));
		incomingCall.set({ userId: SAM, username: 'Sam', isVideoCall: false, routes: ['wabidb'], lock: await sam.lock.card() });
		await calling.answerCall(socket as never, SAM);
		await sam.lock.met(socket.all('call-answer')[0].lock);
		expect(sam.lock.view).toEqual({ state: 'locked' });
		sam.lock.ready();
		await quiet();
		expect(view()).toEqual({ state: 'locked' });
		speak();
		await quiet();
		for (const piece of voices(socket)) expect(piece).toMatchObject({ lock: 1 });
	});

	test('what the answer brings gets there through the app', async () => {
		const socket = connect(), sam = new Sam(socket, 'called', await device('sams')), manager = new SocketManager() as any;
		manager.socketInstance = socket;
		manager.bindStateEventListeners(socket);
		await calling.startCall(socket as never, SAM, false, { displayName: 'Sam' });
		sam.passes = () => null; // the card is all there is
		socket.receive('call-accepted', { userId: SAM, username: 'Sam', isVideoCall: false, route: 'wabidb', fallback: null, lock: JSON.stringify({ hello: JSON.parse(await sam.lock.card()).hello }) });
		await quiet();
		expect(view()).toEqual({ state: 'waiting' });
	});

	test('an older app over there: the call goes on in the open, and says so first', async () => {
		const socket = connect(), said: string[] = [];
		const stop = callLockViews.subscribe((all) => { if (all[CALL]) said.push(`${all[CALL].state} ${voices(socket).filter(({ lock }) => !lock).length}`); });
		await rings(socket, null);
		speak();
		stop();
		expect(view()).toEqual({ state: 'open', why: 'older-app' });
		expect(said.at(-1)).toBe('open 0');
		expect(voices(socket).at(-1)).toMatchObject({ payload: btoa('\x01\x02\x03') });
		expect(voices(socket).at(-1).lock).toBeUndefined();
		expect(localStorage.getItem(KEPT)).toBeNull();
	});

	test('an older app that is only found out in the call: the voice begins anew, and so do the pictures', async () => {
		const socket = connect(), pictures = spyOn(WabidbVideoLane.prototype, 'beginAnew');
		await calling.startCall(socket as never, SAM, false, { displayName: 'Sam' });
		calling.beginEstablishedDirectCall();
		await calling.createCallOffer(socket as never, SAM, 'Sam', { plan: SERVER_WAY }); // the server is older as well
		await quiet();
		for (let page = 0; page < 3; page++) speak();
		await quiet();
		expect([view(), voices(socket).filter(({ lock }) => !lock)]).toEqual([{ state: 'asking' }, []]);
		pictures.mockClear();
		socket.receive('wabidb-media', { sessionId: SESSION, kind: 'audio', seq: 9, payload: btoa('hello'), userId: '2', senderSocket: 'socket-sam' });
		await quiet();
		for (let page = 0; page < 3; page++) speak();
		await quiet();
		expect(view()).toEqual({ state: 'open', why: 'older-app' });
		expect(voices(socket).filter(({ lock }) => !lock).map(({ seq }) => seq)).toEqual([0, 1, 2]);
		expect(pictures).toHaveBeenCalled();
		pictures.mockRestore();
	});

	test('where calls with Sam were locked before, it asks, and until then nothing goes out', async () => {
		localStorage.setItem(KEPT, JSON.stringify([SAM]));
		const socket = connect();
		await rings(socket, null);
		speak();
		await quiet();
		expect([view(), voices(socket)]).toEqual([{ state: 'ask', why: 'older-app' }, []]);
		answerLock(CALL, 'talkAnyway');
		await quiet();
		speak();
		expect(view()).toEqual({ state: 'open', why: 'older-app' });
		expect(voices(socket).length).toBeGreaterThan(0);
	});

	test('a ring that is not from Sam: it is not taken, and the person reads why', async () => {
		const socket = connect(), card = JSON.parse(await new Sam(socket, 'caller', await device('sams')).lock.card());
		incomingCall.set({ userId: SAM, username: 'Sam', isVideoCall: false, routes: ['wabidb'], lock: JSON.stringify({ hello: { ...card.hello, call: (await device('x')).device.enc } }) });
		expect(await calling.answerCall(socket as never, SAM)).toBeNull();
		expect(socket.all('call-answer')).toEqual([]);
		expect(socket.all('call-reject')).toEqual([expect.objectContaining({ callerId: SAM })]);
		expect([get(incomingCall), get(callOfflineNotice), liveTracks('audio')]).toEqual([null, expect.stringContaining('Wabi'), 0]);
		expect(get(callLockViews)).toEqual({});
	});

	test('an answer that is not from Sam ends the call on both sides', async () => {
		const socket = connect(), sam = new Sam(socket, 'called', await device('sams'));
		await calling.startCall(socket as never, SAM, false, { displayName: 'Sam' });
		const card = JSON.parse(await sam.lock.card());
		calling.beginEstablishedDirectCall();
		const connects = calling.createCallOffer(socket as never, SAM, 'Sam', { plan: SERVER_WAY, lock: JSON.stringify({ hello: { ...card.hello, call: keys.device!.device.enc } }) });
		await expect(connects).rejects.toThrow('cancelled');
		await quiet();
		expect(socket.all('call-end')).toEqual([{ participants: [SAM] }]);
		expect([get(calling.isInCall), liveTracks('audio'), voices(socket)]).toEqual([false, 0, []]);
		expect(get(callOfflineNotice)).toBeTruthy();
	});

	test('hanging up while the ring is still being made: it does not ring over there', async () => {
		const socket = connect(), starts = calling.startCall(socket as never, SAM, false, { displayName: 'Sam' });
		let off = () => {};
		await Promise.race([starts, new Promise<void>((done) => { off = outgoingCall.subscribe((ring) => { if (ring) done(); }); })]);
		off();
		calling.cancelOutgoingCall(socket as never);
		await starts;
		await quiet();
		expect([socket.all('call-initiate'), get(outgoingCall), liveTracks('audio')]).toEqual([[], null, 0]);
	});

	test('who records is said under the lock as well, once, and not any more when the call is over', async () => {
		const socket = connect(), sam = new Sam(socket, 'called', await device('sams')), names = () => get(directCallRecordingParticipants).map(({ username }) => username);
		await rings(socket, sam);
		sam.lock.recordsNow(true);
		await quiet();
		expect(names()).toEqual(['Sam']);
		applyRemoteRecordingPresence({ active: true, scope: 'direct', recorder: { userId: SAM, username: 'Sam' } });
		expect(names()).toEqual(['Sam']);

		// Record, Stop and Record again: the end of the first one comes after the beginning of the second.
		recordsHere(CALL, 'one');
		recordsHere(CALL, 'two');
		recordsHere(null, 'one');
		await quiet();
		expect(sam.records).toEqual([true]);
		expect(JSON.stringify(media(socket))).not.toContain('record');
		recordsHere(CALL, 'two'); // it says so again and again, as long as it runs
		await quiet();
		const before = media(socket).length;
		recordsHere(CALL, 'two');
		await quiet();
		expect(media(socket).length).toBe(before);

		// Sam's page breaks off in the middle of it: nobody says that it has stopped.
		calling.endCall(socket as never);
		expect(names()).toEqual([]);
	});

	test('a recording that runs already when the call begins is said in it', async () => {
		const socket = connect(), sam = new Sam(socket, 'called', await device('sams'));
		recordsHere(CALL, 'one');
		await rings(socket, sam);
		expect(sam.records).toEqual([true]);
	});

	test('a recording of another call is not said in this one', async () => {
		const socket = connect(), sam = new Sam(socket, 'called', await device('sams'));
		await rings(socket, sam);
		recordsHere('direct:user-9', 'one');
		recordsHere('room-1', 'two');
		await quiet();
		expect(sam.records).toEqual([]);
	});
});

describe('a call of two from device to device', () => {
	const DIRECT = { primary: 'p2p', fallback: 'wabidb' } as const, used = (sdp: string) => FixturePeer.all.some(({ remoteDescription }) => (remoteDescription as { sdp?: string } | null)?.sdp === sdp);
	/** Nothing of it was used, and both sides hear that the call is over. */
	function ended(socket: FixtureSocket, sdp: string) {
		expect([used(sdp), get(calling.isInCall), liveTracks('audio'), socket.all('call-end')]).toEqual([false, false, 0, [{ participants: [SAM] }]]);
	}
	async function connected() {
		const socket = connect(), sam = new Sam(socket, 'caller', await device('sams'));
		incomingCall.set({ userId: SAM, username: 'Sam', isVideoCall: false, routes: ['p2p'], lock: await sam.lock.card() });
		await calling.answerCall(socket as never, SAM);
		await sam.lock.met(socket.all('call-answer')[0].lock);
		return { socket, sam };
	}

	test('what each side says about its end is signed, and then it is locked', async () => {
		const { socket, sam } = await connected();
		await calling.handleCallOffer(socket as never, SAM, 'Sam', await sam.lock.signed('call-offer', { type: 'offer', sdp: 'theirs', keepsConnection: true } as const));
		await quiet();
		expect(last(FixturePeer.all).remoteDescription).toMatchObject({ sdp: 'theirs' });
		expect(await sam.lock.takes('call-answer-sdp', overTheWire(last(socket.all('call-answer-sdp')).answer))).toBe(true);
		expect([view(), sam.lock.view]).toEqual([{ state: 'locked' }, { state: 'locked' }]);

		// That this device records goes out with a word of its own.
		const before = socket.all('call-offer').length;
		recordsHere(CALL, 'one');
		await quiet();
		expect(socket.all('call-offer').length).toBe(before + 1);
		expect(last(socket.all('call-offer')).offer.lock).toMatchObject({ records: 1 });
	});

	test('a connection that stands is changed in place, and the answer to that is signed as well', async () => {
		const { socket, sam } = await connected(), print = 'a=fingerprint:sha-256 Sams\r\n';
		const offers = async (sdp: string) => calling.handleCallOffer(socket as never, SAM, 'Sam', await sam.lock.signed('call-offer', { type: 'offer', sdp, keepsConnection: true } as const));
		await offers(print);
		const { length } = FixturePeer.all;
		await offers(`${print}with a camera`);
		await quiet();
		expect([FixturePeer.all.length, used(`${print}with a camera`), socket.all('call-answer-sdp').length]).toEqual([length, true, 2]);
		expect(await sam.lock.takes('call-answer-sdp', overTheWire(last(socket.all('call-answer-sdp')).answer))).toBe(true);
		expect(view()).toEqual({ state: 'locked' });
	});

	test('a shared screen goes to the person in the call, and only their answer connects it', async () => {
		const { socket, sam } = await connected();
		await calling.handleCallOffer(socket as never, SAM, 'Sam', await sam.lock.signed('call-offer', { type: 'offer', sdp: 'theirs', keepsConnection: true } as const));
		await calling.startScreenShare(socket as never);
		const { requestId } = last(socket.all('start-screen-share'));
		await calling.createScreenShareOffer(socket as never, 'user-9', requestId);
		expect([socket.all('webrtc-offer'), view()]).toEqual([[], { state: 'locked' }]);
		await calling.createScreenShareOffer(socket as never, SAM, requestId);
		expect(await sam.lock.takes(`webrtc-offer:${requestId}`, overTheWire(last(socket.all('webrtc-offer')).offer))).toBe(true);

		// And only Sam's own answer connects it.
		const answer = (sdp: string) => sam.lock.signed(`webrtc-answer:${requestId}`, { type: 'answer', sdp } as const);
		await calling.handleScreenShareAnswer(SAM, await answer('their screen'), undefined, requestId);
		expect(used('their screen')).toBe(true);
		await calling.handleScreenShareAnswer(SAM, { ...await answer('theirs again'), sdp: 'somebody else' } as never, undefined, requestId);
		await quiet();
		ended(socket, 'somebody else');
	});

	test('a screen that Sam shares: theirs is taken, with an answer that is signed, and one that was changed on the way ends the call', async () => {
		const { socket, sam } = await connected();
		await calling.handleCallOffer(socket as never, SAM, 'Sam', await sam.lock.signed('call-offer', { type: 'offer', sdp: 'theirs', keepsConnection: true } as const));
		const offer = (id: string) => sam.lock.signed(`webrtc-offer:${id}`, { type: 'offer', sdp: id } as const);
		await calling.handleScreenShareOffer(socket as never, SAM, 'Sam', await offer('screen-1'), undefined, 'screen-1');
		expect(used('screen-1')).toBe(true);
		expect(await sam.lock.takes('webrtc-answer:screen-1', overTheWire(last(socket.all('webrtc-answer')).answer))).toBe(true);
		await calling.handleScreenShareOffer(socket as never, SAM, 'Sam', { ...await offer('screen-2'), sdp: 'somebody else' } as never, undefined, 'screen-2');
		await quiet();
		ended(socket, 'somebody else');
	});

	test.each([['theirs', true], ['somebody else', false]] as const)('the answer to our offer, with %p in it', async (sdp, good) => {
		const socket = connect(), sam = new Sam(socket, 'called', await device('sams'));
		await calling.startCall(socket as never, SAM, false, { displayName: 'Sam' });
		await sam.lock.met(socket.all('call-initiate')[0].lock);
		calling.beginEstablishedDirectCall();
		await calling.createCallOffer(socket as never, SAM, 'Sam', { plan: DIRECT, lock: await sam.lock.card() });
		await quiet();
		expect(await sam.lock.takes('call-offer', overTheWire(last(socket.all('call-offer')).offer))).toBe(true);
		await calling.handleCallAnswer(SAM, { ...await sam.lock.signed('call-answer-sdp', { type: 'answer', sdp: 'theirs' } as const), sdp });
		await quiet();
		if (good) expect([used(sdp), view()]).toEqual([true, { state: 'locked' }]); else ended(socket, sdp);
	});

	test('what still comes of a call that is over is not taken, and leaves the lock of the next one alone', async () => {
		const { socket, sam } = await connected();
		const [offer, answer] = await Promise.all([sam.lock.signed('call-offer', { type: 'offer', sdp: 'late', keepsConnection: true } as const), sam.lock.signed('call-answer-sdp', { type: 'answer', sdp: 'late' } as const)]);
		calling.endCall(socket as never);
		await calling.startCall(socket as never, 'user-3', false, { displayName: 'Tom' });
		const next = lockFor('user-3');
		expect([await takesFrom(SAM, 'call-offer', offer), await takesFrom(SAM, 'call-answer-sdp', answer)]).toEqual([false, false]);
		expect(() => lockFor(SAM)).toThrow('over');
		await calling.handleCallOffer(socket as never, SAM, 'Sam', offer);
		await calling.handleCallAnswer(SAM, answer);
		await quiet();
		expect([used('late'), lockFor('user-3') === next]).toEqual([false, true]);
	});

	test('a call that ends while its offer is still being made: nothing of it goes out, and the next one keeps its lock', async () => {
		const made = Promise.withResolvers<void>(), slow = spyOn(FixturePeer.prototype, 'createOffer').mockImplementation(async () => { await made.promise; return { type: 'offer', sdp: 'mine' }; });
		try {
			const socket = connect(), sam = new Sam(socket, 'called', await device('sams'));
			await calling.startCall(socket as never, SAM, false, { displayName: 'Sam' });
			calling.beginEstablishedDirectCall();
			const offers = calling.createCallOffer(socket as never, SAM, 'Sam', { plan: DIRECT, lock: await sam.lock.card() }).catch((error) => error.name);
			await quiet();
			expect(slow).toHaveBeenCalled();
			calling.endCall(socket as never);
			await calling.startCall(socket as never, 'user-3', false, { displayName: 'Tom' });
			const next = lockFor('user-3');
			made.resolve();
			expect(await offers).toBe('AbortError');
			await quiet();
			expect([socket.all('call-offer'), lockFor('user-3') === next]).toEqual([[], true]);
		} finally { slow.mockRestore(); }
	});

	test('a description that was changed on the way is not used, and the call ends', async () => {
		const { socket, sam } = await connected();
		const offer = await sam.lock.signed('call-offer', { type: 'offer', sdp: 'theirs', keepsConnection: true } as const);
		await calling.handleCallOffer(socket as never, SAM, 'Sam', { ...offer, sdp: 'somebody else' });
		await quiet();
		expect(socket.all('call-answer-sdp')).toEqual([]);
		ended(socket, 'somebody else');
	});
});
