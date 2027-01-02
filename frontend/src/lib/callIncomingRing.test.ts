import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixtureSocket, ME, pass, settle, signIn } from '../../test/callCoreFixture';

const { SocketManager } = await import('./socketConnectionCore');
const { incomingCall, activeCallSessionId } = await import('./callingStateStores');
const { answerCall, rejectCall } = await import('./calling_impl_core');

const manager = new SocketManager() as any;
let made = 0;
/** The app's next connection. In `init` the server says what still rings; an older one says nothing about it. */
async function connection(ringing?: object[], channels: object[] = []): Promise<FixtureSocket> {
	const socket = new FixtureSocket(`ring-${++made}`);
	manager.destroySocket();
	manager.socketInstance = socket;
	manager.bindStateEventListeners(socket);
	socket.receive('init', { channels, users: [], serverMembers: [], ringing });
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
		await connection([{ ...ann, isVideoCall: true, routes: ['wabidb', 'p2p'], lock: 'a card' }]);
		expect(get(incomingCall)).toEqual({ userId: 'user-2', username: 'Ann', isVideoCall: true, channelId: undefined, channelName: undefined, routes: ['wabidb', 'p2p'], lock: 'a card' });
		await pass(46);
		expect(rings()).toBeNull();
		await connection([{ ...ann, channelId: 'ch_trip', channelName: 'Trip' }]);
		expect([get(incomingCall)?.channelId, get(incomingCall)?.channelName]).toEqual(['ch_trip', 'Trip']);
		// A group this app does not know is not offered.
		await connection([{ ...ann, channelId: 'group-unknown', channelName: 'Unknown' }]);
		expect(rings()).toBeNull();
	});

	for (const [kind, room] of [['direct', {}], ['group', { channelId: 'ch_trip' }]] as [string, { channelId?: string }][]) {
		// A ring has its own id every time.
		let call: typeof ann & { ringId: string }, next: typeof call, no: object;
		beforeEach(() => {
			call = { ...ann, ...room, ringId: `ring-${++made}` };
			next = { ...call, ringId: `ring-${++made}` };
			no = { callerId: 'user-2', ...room, ringId: call.ringId };
		});
		/** It rings, the connection breaks, whether the app knows it already or not, and the person says no. */
		const declined = async (knows: boolean, ring: object = call) => {
			const said: object[] = [];
			incomingCall.set(null);
			const before = await connection([]);
			before.receive('call-incoming', ring);
			before.connected = !knows;
			// The real one keeps what is said before it is connected; the one here does not.
			before.emit = (event: string, data: object) => { if (event === 'call-reject') said.push(data); return before; };
			rejectCall(before as never, 'user-2', room);
			expect(rings()).toBeNull();
			return said;
		};

		for (const knows of [true, false]) test(`declined on a connection that is gone, ${knows ? 'and the app knows it' : 'which nobody noticed yet'}: that ${kind} call does not ring again, and the server hears it`, async () => {
			expect(await declined(knows)).toEqual([no]);
			const heard: (string | null)[] = [];
			const stop = incomingCall.subscribe(ring => heard.push(ring?.userId ?? null));
			// It got lost twice.
			for (let time = 0; time < 2; time++) expect((await connection([call])).all('call-reject')).toEqual([no]);
			expect(new Set(heard)).toEqual(new Set([null]));
			stop();
			expect((await connection([])).all('call-reject')).toEqual([]);
			// That was this ring. The next one of the same person rings.
			let socket = await connection([next]);
			expect([get(incomingCall)?.ringId, socket.all('call-reject')]).toEqual([next.ringId, []]);
			await declined(knows);
			socket = await connection([]);
			socket.receive('call-incoming', next);
			expect([get(incomingCall)?.ringId, socket.all('call-reject')]).toEqual([next.ringId, []]);
		});

		test(`declined while the app has no connection at all: that ${kind} call does not ring again either`, async () => {
			(await connection([])).receive('call-incoming', call);
			rejectCall(null, 'user-2', room);
			expect(rings()).toBeNull();
			const socket = await connection([call]);
			expect([rings(), socket.all('call-reject')]).toEqual([null, [no]]);
		});

		test(`somebody else rings after a declined ${kind} call: that rings`, async () => {
			await declined(false);
			const other = { ...bob, ...room, ringId: next.ringId };
			const socket = await connection([call, other]);
			expect([rings(), socket.all('call-reject')]).toEqual(['user-3', [no]]);
			rejectCall(socket as never, 'user-3', room);
			expect(socket.all('call-reject').at(-1)).toEqual({ callerId: 'user-3', ...room, ringId: next.ringId });
		});

		test(`the same person rang once more while the connection was away: a no is for the ${kind} call that rings now`, async () => {
			(await connection([])).receive('call-incoming', call);
			const socket = await connection([next]);
			rejectCall(socket as never, 'user-2', room);
			expect(socket.all('call-reject')).toEqual([{ ...no, ringId: next.ringId }]);
		});

		test(`the next person signs in on the same page while a declined ${kind} call rings: it rings for them`, async () => {
			await declined(false);
			signIn(ME + 1);
			try {
				const socket = await connection([call]);
				expect([rings(), socket.all('call-reject')]).toEqual(['user-2', []]);
			} finally { signIn(ME); }
			// And it stays declined for who declined it.
			expect([(await connection([call])).all('call-reject'), rings()]).toEqual([[no], null]);
		});

		test(`an older server names no ring: a no to a ${kind} call goes out at once, as before, and the next call rings`, async () => {
			const old = { ...ann, ...room };
			expect(await declined(true, old)).toEqual([{ callerId: 'user-2', ...room }]);
			const socket = await connection();
			socket.receive('call-incoming', old);
			expect([rings(), socket.all('call-reject')]).toEqual(['user-2', []]);
		});
	}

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
		socket.receive('call-incoming', { ...bob, ringId: 'bobs' });
		expect(socket.all('call-reject')).toEqual([{ callerId: 'user-3', ringId: 'bobs', reason: 'busy' }]);
	});

	test('a group call that was answered on a connection that is gone, and then declined, does not ring again', async () => {
		const call = { ...ann, channelId: 'ch_trip', ringId: 'the-trip' }, no = { callerId: 'user-2', channelId: 'ch_trip', ringId: 'the-trip' };
		const trip = [{ id: 'ch_trip', name: 'Trip', type: 'group', membershipRevision: '1', ownerId: 'user-1', members: ['user-1', 'user-2'] }];
		const said: [string, object][] = [], before = await connection([], trip);
		before.receive('call-incoming', call);
		before.emit = (event: string, data: object) => { said.push([event, data]); return before; };
		const answer = answerCall(before as never, 'user-2', false, { channelId: 'ch_trip', localDisplayName: 'Me' }).then(() => 'answered', () => 'given up');
		await settle();
		rejectCall(before as never, 'user-2', { channelId: 'ch_trip' });
		expect(await answer).toBe('given up');
		expect(said.slice(-2)).toEqual([['group-call-leave', { channelId: 'ch_trip' }], ['call-reject', no]]);
		const socket = await connection([call], trip);
		expect([rings(), socket.all('call-reject')]).toEqual([null, [no]]);
	});

	test('no common way for the call: the no names the ring, and it does not ring again when that got lost', async () => {
		const before = await connection([]), call = { ...ann, ringId: 'no-way', routes: ['p2p'] };
		const offered = globalThis.RTCPeerConnection;
		before.receive('call-incoming', call);
		// This device can only take calls that go through the server.
		globalThis.RTCPeerConnection = undefined as never;
		try { expect(await answerCall(before as never, 'user-2')).toBeNull(); } finally { globalThis.RTCPeerConnection = offered; }
		expect(before.all('call-reject')).toEqual([{ callerId: 'user-2', ringId: 'no-way', reason: 'route_mismatch' }]);
		await connection([call]);
		expect(rings()).toBeNull();
	});

	test('the caller rings once more while the question for the microphone is open, and it is refused: the new ring goes on', async () => {
		const socket = await connection([]), first = { ...ann, ringId: 'first' }, second = { ...ann, ringId: 'second' };
		const { mediaDevices } = navigator, { getUserMedia } = mediaDevices;
		let refuse = () => {};
		mediaDevices.getUserMedia = () => new Promise((_, no) => { refuse = () => no(new DOMException('no', 'NotAllowedError')); });
		try {
			socket.receive('call-incoming', first);
			const answer = answerCall(socket as never, 'user-2').then(() => 'answered', () => 'failed');
			await settle();
			socket.receive('call-cancelled', { userId: 'user-2' });
			await settle();
			socket.receive('call-incoming', second);
			refuse();
			expect(await answer).toBe('failed');
		} finally { mediaDevices.getUserMedia = getUserMedia; }
		expect(socket.all('call-reject')).toEqual([{ callerId: 'user-2', ringId: 'first', reason: 'could_not_answer' }]);
		expect(get(incomingCall)?.ringId).toBe('second');
	});
});
