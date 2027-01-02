import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { cameras, connect, keys, liveTracks, lose, settle, speak, type FixtureSocket } from '../../test/callCoreFixture';
import { device } from './callLock/testCall';

/** What locks a call, on its way here. */
const file = { way: null as Promise<unknown> | null };
const real = { ...await import('./loadLater') };
mock.module('./loadLater', () => ({ ...real, scriptLater: (ask: () => Promise<Record<string, unknown>>, _from: string, take: (found: Record<string, unknown>) => unknown) => real.once(async () => {
	await file.way;
	return take(await ask());
}) }));

const { SocketManager } = await import('./socketConnectionCore');
const calling = await import('./calling_impl_core');
const { disconnectWabidbCall, getWabidbRelayDiagnostics } = await import('./callingWabidb');
const { callSessionManager } = await import('./callSessionManager');
const { activeCallSessionId, activeVoiceChannel, callLockViews, callMode, callOfflineNotice, incomingCall, outgoingCall } = await import('./callingStateStores');
const { toasts } = await import('./toast');

const ANN = 'user-2', BOB = 'user-3';
type Ring = Parameters<typeof incomingCall.set>[0] & object;
let rings = 0;
const ring = (more: Partial<Ring> = {}): Ring => ({ userId: ANN, username: 'Ann', isVideoCall: false, routes: ['wabidb'], lock: null, ringId: `ring-${++rings}`, ...more });
const answer = (socket: FixtureSocket) => calling.answerCall(socket as never, get(incomingCall)!.userId, get(incomingCall)!.isVideoCall);
const names = (socket: FixtureSocket, event: string) => socket.all(event).map(({ ringId }) => ringId);

/** What there is of a call here. */
const here = () => ({ inCall: get(calling.isInCall), mode: get(callMode), call: get(activeCallSessionId), sessions: callSessionManager.list().length, signs: get(callLockViews),
	microphones: liveTracks('audio'), cameras: liveTracks('video'), notice: get(callOfflineNotice), toast: toasts.snapshot().current });
const NOTHING = { inCall: false, mode: null, call: null, sessions: 0, signs: {}, microphones: 0, cameras: 0, notice: null, toast: null } as ReturnType<typeof here>;

/** Something that takes as long as the test wants. */
function wait() { let done = () => {}; const until = new Promise<void>((resolve) => { done = resolve; }); return { until, done }; }
const { mediaDevices } = navigator, { getUserMedia } = mediaDevices;
/** The browser asks the person for the microphone. */
function asksForTheMicrophone() {
	const { until, done } = wait();
	mediaDevices.getUserMedia = async (wanted) => { if (wanted?.audio) await until; return getUserMedia.call(mediaDevices, wanted); };
	return { allows: done };
}
/** The server lets this device into the call's room only later. */
function takesItsTime(socket: FixtureSocket) {
	const emit = socket.emit.bind(socket), late: object[] = [];
	socket.emit = (event, data) => { if (event !== 'join-wabidb-call') return emit(event, data); socket.sent.push([event, data]); late.push(data); return socket; };
	return { letsIn: () => { for (const room of late.splice(0)) socket.receive('wabidb-call-joined', room); } };
}

const manager = new SocketManager() as any;
/** The app's next connection. In `init` the server says what still rings. */
async function connection(ringing: object[] = []): Promise<FixtureSocket> {
	const socket = connect();
	manager.destroySocket();
	manager.socketInstance = socket;
	manager.bindStateEventListeners(socket);
	socket.receive('init', { channels: [], users: [], serverMembers: [], ringing });
	await settle();
	return socket;
}

beforeEach(() => { jest.useFakeTimers(); });
afterEach(async () => {
	calling.cleanupAllConnections();
	callSessionManager.leaveAll();
	await disconnectWabidbCall();
	incomingCall.set(null);
	callOfflineNotice.set(null);
	toasts.clear();
	mediaDevices.getUserMedia = getUserMedia;
	cameras[0].opening = undefined;
	keys.device = null;
	jest.useRealTimers();
});

/** How a ring ends while it is being answered, and whether the caller hears a no. */
const ends: [string, (socket: FixtureSocket) => void, boolean][] = [
	['somebody says no', (socket) => calling.rejectCall(socket as never, ANN), true],
	['the caller gives up, or another device has taken it', () => calling.handleIncomingCallCancelled(ANN), false]
];

// Once the file is here it stays, so this comes first.
test('while what locks the call is still on its way: nothing begins when it comes', async () => {
	const { until, done } = wait(), socket = connect();
	file.way = until;
	const answered = ends.map(([, end]) => {
		incomingCall.set(ring());
		const given = answer(socket);
		end(socket);
		return given;
	});
	await settle();
	done();
	expect(await Promise.all(answered)).toEqual([null, null]);
	await settle();
	expect([socket.sent, here()]).toEqual([[['call-reject', { callerId: ANN, ringId: 'ring-1' }]], NOTHING]);
});

describe('the ring is over while it is being answered here', () => {
	for (const [what, end, no] of ends) {
		for (const [way, more] of [['over the server', {}], ['directly', { routes: ['p2p'] }], ['with an older app', { routes: undefined, lock: undefined, ringId: undefined }], ['with a picture', { isVideoCall: true }]] as [string, Partial<Ring>][]) {
			test(`${what}, at any moment ${way}: nothing of it is left, and nobody hears an answer`, async () => {
				for (let turns = 0; ; turns++) {
					const socket = connect(), mine = ring({ ringId: `any-${turns}`, ...more });
					incomingCall.set(mine);
					const answered = answer(socket);
					for (let turn = 0; turn < turns; turn++) await Promise.resolve();
					if (socket.all('call-answer').length) { expect(turns).toBeGreaterThan(40); await answered; break; }
					end(socket);
					// At once. What the browser has opened this very moment goes off in the next one.
					expect([turns, get(incomingCall), { ...here(), microphones: 0, cameras: 0 }]).toEqual([turns, null, NOTHING]);
					expect(await answered).toBeNull();
					await settle();
					expect([turns, socket.all('call-answer'), socket.all('call-reject').map(({ ringId }) => ringId), here()]).toEqual([turns, [], no ? [mine.ringId] : [], NOTHING]);
				}
			});
		}

		test(`${what} while the browser asks for the microphone: it goes off again when it comes`, async () => {
			const socket = connect(), { allows } = asksForTheMicrophone();
			incomingCall.set(ring());
			const answered = answer(socket);
			await settle();
			end(socket);
			expect(await answered).toBeNull();
			allows();
			await settle();
			expect([socket.all('call-answer'), socket.all('call-reject').length, here()]).toEqual([[], Number(no), NOTHING]);
		});

		test(`${what} while the camera starts: the microphone is off at once, and the camera when it comes`, async () => {
			const socket = connect(), { until, done } = wait();
			cameras[0].opening = until;
			incomingCall.set(ring({ isVideoCall: true }));
			const answered = answer(socket);
			await settle();
			expect(here()).toMatchObject({ inCall: false, microphones: 1 });
			end(socket);
			expect(here()).toEqual(NOTHING);
			expect(await answered).toBeNull();
			done();
			await settle();
			expect([socket.all('call-answer'), socket.all('call-reject').length, here()]).toEqual([[], Number(no), NOTHING]);
		});

		test(`${what} while the way over the server is made: the next one can ring at once, and is answered`, async () => {
			const socket = await connection(), { letsIn } = takesItsTime(socket);
			incomingCall.set(ring());
			const answered = answer(socket);
			await settle();
			expect(here()).toMatchObject({ inCall: true, call: 'direct:user-2', microphones: 1 });
			end(socket);
			expect(here()).toEqual(NOTHING);
			expect(await answered).toBeNull();
			socket.receive('call-incoming', ring({ userId: BOB, username: 'Bob', ringId: 'bobs' }));
			const next = answer(socket);
			await settle();
			letsIn();
			await next;
			expect([names(socket, 'call-answer').length, names(socket, 'call-reject').includes('bobs'), here()]).toMatchObject([1, false, { inCall: true, call: 'direct:user-3', sessions: 1, microphones: 1, notice: null }]);
			expect(socket.all('call-answer')[0].callerId).toBe(BOB);
			const before = socket.sent.length;
			speak();
			expect(socket.sent.slice(before).some(([event, piece]) => event === 'wabidb-media' && piece.sessionId === 'dm:user-1:user-3' && piece.payload)).toBe(true);
		});

		test(`${what} right before the answer goes out`, async () => {
			const mine = await device('mine'), { until, done } = wait(), socket = connect();
			let signs = 0;
			keys.device = { ...mine, sign: async (text) => { signs++; await until; return mine.sign(text); } };
			incomingCall.set(ring());
			const answered = answer(socket);
			await settle();
			// The call stands here, and all that is missing is what this device says about itself.
			expect([signs, here()]).toMatchObject([1, { inCall: true, call: 'direct:user-2' }]);
			end(socket);
			expect(here()).toEqual(NOTHING);
			expect(await answered).toBeNull();
			done();
			await settle();
			expect([socket.all('call-answer'), socket.all('call-reject').length, here()]).toEqual([[], Number(no), NOTHING]);
		});

		for (const listens of [false, true]) test(`${what}, and the call was taken from a voice room${listens ? ' that is only listened to' : ''}: that goes on as it was`, async () => {
			const socket = connect(), { letsIn } = takesItsTime(socket), joined = calling.joinVoiceChannel(socket as never, 'room', { listenOnly: listens });
			await settle();
			letsIn();
			await joined;
			if (!listens) calling.toggleMute();
			const before = here(), muted = get(calling.isMuted), { until, done } = wait();
			const same = () => expect([here(), get(calling.isMuted), get(activeVoiceChannel)?.id, getWabidbRelayDiagnostics().map(({ key }) => key)]).toEqual([before, muted, listens ? undefined : 'room', ['room']]);
			for (const camera of [until, undefined]) { // while the camera starts, and then while the way is made
				cameras[0].opening = camera;
				incomingCall.set(ring({ isVideoCall: true }));
				const answered = answer(socket);
				await settle();
				expect(here().inCall).toBe(true);
				end(socket);
				expect(await answered).toBeNull();
				done();
				await settle();
				same();
			}
			letsIn();
			await settle();
			same();
		});
	}

	test('they call somebody else meanwhile: that call has the microphone, and goes on', async () => {
		const socket = connect(), { allows } = asksForTheMicrophone();
		incomingCall.set(ring());
		const answered = answer(socket);
		await settle();
		calling.rejectCall(socket as never, ANN);
		const started = calling.startCall(socket as never, BOB, false, { displayName: 'Bob' });
		await settle();
		allows();
		await started;
		expect([await answered, socket.all('call-answer'), socket.all('call-initiate').map(({ targetUserId }) => targetUserId)]).toEqual([null, [], [BOB]]);
		expect([get(outgoingCall)?.targetUserId, here()]).toMatchObject([BOB, { call: 'direct:user-3', microphones: 1, notice: null }]);
	});

	test('the same person rings once more, and that is answered: one answer goes out, and nobody hears a no', async () => {
		const socket = await connection(), { allows } = asksForTheMicrophone();
		socket.receive('call-incoming', ring({ ringId: 'first' }));
		const first = answer(socket);
		await settle();
		socket.receive('call-cancelled', { userId: ANN });
		await settle();
		socket.receive('call-incoming', ring({ ringId: 'second' }));
		const second = answer(socket);
		await settle();
		allows();
		expect([await first, Boolean(await second)]).toEqual([null, true]);
		expect([socket.all('call-answer').length, socket.all('call-reject'), here()]).toMatchObject([1, [], { inCall: true, call: 'direct:user-2', sessions: 1, microphones: 1 }]);
	});
});

describe('a new connection while it is being answered', () => {
	test('it still rings: the answer goes out over that one', async () => {
		const before = await connection(), { allows } = asksForTheMicrophone(), call = ring({ ringId: 'goes-on' });
		before.receive('call-incoming', call);
		const answered = answer(before);
		await settle();
		lose(before);
		const socket = await connection([call]);
		allows();
		expect(Boolean(await answered)).toBe(true);
		expect([before.all('call-answer'), socket.all('call-answer').length, socket.all('call-reject'), here()]).toMatchObject([[], 1, [], { inCall: true, microphones: 1 }]);
	});

	test('the caller has given up and rung once more: the answer was not for that ring, which goes on', async () => {
		const before = await connection(), { letsIn } = takesItsTime(before);
		before.receive('call-incoming', ring({ ringId: 'gone' }));
		const answered = answer(before);
		await settle();
		expect(here().inCall).toBe(true);
		lose(before);
		const heard: (string | undefined)[] = [], stop = incomingCall.subscribe((now) => { heard.push(now?.ringId); });
		const socket = await connection([ring({ ringId: 'next' })]);
		stop();
		expect([await answered, get(incomingCall)?.ringId, heard.at(-1), here()]).toEqual([null, 'next', 'next', NOTHING]);
		letsIn();
		expect([socket.all('call-answer'), socket.all('call-reject')]).toEqual([[], []]);
	});
});

test('Answer is pressed twice: that is one answer', async () => {
	const socket = connect(), { allows } = asksForTheMicrophone();
	// As the server does it: whoever answers what does not ring any more hears that it is over.
	const emit = socket.emit.bind(socket);
	socket.emit = (event, data) => {
		emit(event, data);
		if (event === 'call-answer' && socket.all('call-answer').length > 1) calling.handleDirectCallFailure(ANN, 'error', 'Caller disconnected before the call was answered');
		return socket;
	};
	incomingCall.set(ring());
	const both = [answer(socket), answer(socket)];
	await settle();
	both.push(answer(socket));
	allows();
	const [first, ...others] = await Promise.all(both);
	expect(Boolean(first)).toBe(true);
	for (const other of others) expect(other).toBe(first);
	expect([socket.all('call-answer').length, socket.all('call-reject'), here()]).toMatchObject([1, [], { inCall: true, call: 'direct:user-2', sessions: 1, microphones: 1, notice: null }]);
});
