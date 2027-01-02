import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixturePeer, connect, keys, liveTracks, lose, settle, speak, type FixtureSocket } from '../../test/callCoreFixture';
import type { LockView } from './callLock/callLock';
import type { Piece } from './callLock/callPieces';
import type { KeyLine } from './callLock/groupLock';
import { GroupLock } from './callLock/groupLock';
import { LockedWire } from './callLock/lockedWire';
import { device, settled } from './callLock/testCall';
import { Group, GROUP, Person } from './callLock/testGroup';

const { SocketManager } = await import('./socketConnectionCore');
const calling = await import('./calling_impl_core');
const { callSocketInitialized } = await import('./callSocketLifecycle');
const { callSessionManager } = await import('./callSessionManager');
const { groupMembership } = await import('./groupAccess');
const { disconnectWabidbCall } = await import('./callingWabidb');
const { answerLock, beginGroupLock, endGroupLock, groupLockOf, groupLockOver, livekitCarries } = await import('./callLocks');
const { callLockViews, callOfflineNotice, incomingCall, outgoingCall } = await import('./callingStateStores');
const { applyRemoteRecordingPresence, groupCallRecordingParticipants, recordsHere } = await import('./callRecordingPresence');

const TRIP = 'trip', KEPT = 'wabi.calls.locked:https://one.example|1', WAY = 'wabi_call_transport_mode', MINE = btoa('\x01\x02\x03');
const SAM = 'user-2', ANN = 'user-3', TOM = 'user-4';
const view = (): LockView | undefined => get(callLockViews)[TRIP];
const overTheWire = <Words>(words: Words): Words => JSON.parse(JSON.stringify(words ?? null));
/** Until the app and the keys have nothing to do any more. */
const quiet = async () => { for (let turn = 0; turn < 4; turn++) { await settle(); await settled(); } };
/** Something that is there only after a while, for the app or for the keys. */
async function until(there: () => unknown): Promise<void> {
	for (let turn = 0; turn < 400 && !there(); turn++) { await settle(); await settled(); }
	expect(there()).toBeTruthy();
}

/** The app's own place in the call: for the others it is somebody with a card, and the server writes down what goes to it. */
class App extends Person {
	socketOfIt!: FixtureSocket;
	constructor(group: Group, readonly server: { older?: boolean; open?: boolean; hides?: string; refuses?: boolean } = {}) {
		super(group, 'user-1', 'older');
		const tell = (event: string, words: object) => this.socketOfIt.receive(event, { channelId: TRIP, channelName: 'Trip', ...words });
		const about = (user: string) => ({ userId: user, stableUserId: user, username: user });
		const mine = (user: string, other: string, device: string) => (user === this.user ? device : other);
		Object.assign(this, { lock: {
			joined: (user: string, socketId: string, lock: unknown) => tell(mine(user, 'group-call-participant-joined', 'group-call-device-joined'), { ...about(user), socketId, lock }),
			left: (user: string, [socketId]: string[], dropped: boolean) => tell(mine(user, 'group-call-participant-left', 'group-call-device-left'), { ...about(user), socketId, dropped }),
			heard: (userId: string, senderSocket: string, words: unknown) => this.socketOfIt.receive('call-keys', { sessionId: GROUP, userId, senderSocket, words })
		} });
		this.down = (piece) => this.socketOfIt.receive('wabidb-media', piece);
	}

	/** From now on the app has this connection. */
	over(socket: FixtureSocket): FixtureSocket {
		this.socketOfIt = socket;
		const emit = socket.emit.bind(socket);
		socket.emit = (event, data) => {
			emit(event, data);
			if (socket.connected) this.asks(event, overTheWire(data), socket);
			return socket;
		};
		return socket;
	}

	private asks(event: string, data: any, socket: FixtureSocket): void {
		const { group } = this;
		if (event === 'call-keys') group.say(data.to, this);
		if (event === 'wabidb-media' && data.sessionId === GROUP) group.pass(data, this);
		if (event === 'group-call-leave') this.leaves();
		if (event === 'join-wabidb-call') queueMicrotask(() => { for (const piece of group.kept.values()) if (piece.senderSocket !== socket.id) this.hears(piece); });
		if ((event === 'call-initiate' || event === 'call-answer') && data.channelId === TRIP) queueMicrotask(() => {
			const { requestId, lock } = data, { older, open, hides, refuses } = this.server;
			if (refuses) return socket.receive('call-error', { code: 'call_is_locked', message: 'Reload or update it, then join again.', channelId: TRIP, requestId, targetUserId: TRIP });
			const there = [...group.inside.values()];
			Object.assign(this, { card: lock ?? null, socket: socket.id, online: true });
			for (const one of there) one.lock?.joined(this.user, socket.id, this.card);
			group.inside.set(socket.id, this);
			const others = there.filter(({ user }) => user !== hides).map((one) => [one.user, one.socket, one.card]);
			socket.receive(event === 'call-answer' ? 'group-call-admitted' : 'group-call-started', {
				channelId: TRIP, requestId, established: there.length > 0, ...(!older && { with: others, ...(open && { open }) })
			});
		});
	}

	get sent(): any[] { return this.socketOfIt.all('wabidb-media').filter(({ sessionId }) => sessionId === GROUP); }
	get voice(): any[] { return this.sent.filter(({ kind }) => kind === 'audio'); }
}

/** What came out of a lock here, for the app's own relay. */
let heard: Piece[] = [];
const wires = new Set<LockedWire>();
const pass = LockedWire.prototype.pass;
/** So much later, the app and the others look how it is. All of them do so every half a second. */
let every: ReturnType<typeof spyOn<typeof globalThis, 'setInterval'>>, clock: ReturnType<typeof spyOn<Performance, 'now'>>, later = 0, others: Person[] = [];
async function tick(ms = 0): Promise<void> {
	later += ms;
	for (const [run, each] of [...every.mock.calls]) if (each === 500) (run as () => void)();
	for (const { lock } of others) lock?.tick();
	await quiet();
}
const passes = spyOn(LockedWire.prototype, 'pass');
beforeAll(() => { passes.mockImplementation(function (this: LockedWire, piece: Piece) { if (!wires.has(this)) heard.push(piece); pass.call(this, piece); }); });
afterAll(() => { passes.mockRestore(); });

/** The app, in a group that can be called, and the server it is connected to. */
function app(server: App['server'] = {}): { group: Group; me: App; socket: FixtureSocket; manager: any } {
	const group = new Group(), me = new App(group, server), socket = me.over(connect()), manager = new SocketManager() as any;
	Object.defineProperty(group, 'now', { get: () => performance.now() });
	others = group.people;
	manager.socketInstance = socket;
	manager.bindStateEventListeners(socket);
	groupMembership.beginConnection();
	const realm = groupMembership.realm()!;
	groupMembership.apply({ id: TRIP, name: 'Trip', type: 'group', createdAt: 0, ownerId: 'user-1', members: ['user-1', SAM, ANN, TOM], membershipRevision: '1' } as never, realm);
	groupMembership.finishInit(realm);
	return { group, me, socket, manager };
}
async function comes(group: Group, user: string, identity?: 'older'): Promise<Person> {
	const one = group.person(user, identity ?? await device(`of ${user}`));
	await one.enters();
	if (one.lock) wires.add(one.wire);
	await quiet();
	return one;
}
/** This side calls the group, or goes into its call. */
async function calls(socket: FixtureSocket): Promise<void> {
	await calling.startGroupCall(socket as never, TRIP, 'Trip');
	await quiet();
}
async function says(): Promise<void> { speak(); await quiet(); }

beforeEach(async () => {
	keys.device = await device('mine');
	heard = [];
	later = 0;
	const now = performance.now.bind(performance);
	every = spyOn(globalThis, 'setInterval');
	clock = spyOn(performance, 'now').mockImplementation(() => now() + later);
});
afterEach(async () => {
	calling.cleanupAllConnections();
	await disconnectWabidbCall();
	callOfflineNotice.set(null);
	recordsHere(null, 'one');
	for (const key of [KEPT, WAY]) localStorage.removeItem(key);
	wires.clear();
	FixturePeer.all = [];
	keys.device = null;
	every.mockRestore();
	clock.mockRestore();
});

describe('the call of a group over the server', () => {
	test('it is locked before the first word, for everybody who comes, and the sign goes with the call', async () => {
		const { group, me, socket } = app();
		await calls(socket);
		expect(view()).toEqual({ state: 'alone' });
		const sam = await comes(group, SAM);
		await until(() => me.voice.length || (speak(), false));
		const ann = await comes(group, ANN);
		expect([view(), sam.state, ann.state]).toEqual([{ state: 'locked' }, 'locked', 'locked']);
		await says();
		for (const piece of me.sent) expect(piece.lock).toBeTruthy();
		expect([sam.words.at(-1), ann.words.at(-1)]).toEqual([atob(MINE), atob(MINE)]);
		sam.says('from Sam');
		ann.says('from Ann');
		await quiet();
		expect(heard.filter(({ payload }) => payload).map(({ userId, payload }) => `${userId} ${atob(payload!)}`)).toEqual(['2 from Sam', '3 from Ann']);
		expect([group.twice, JSON.parse(localStorage.getItem(KEPT)!)]).toEqual([[], [GROUP]]);

		calling.endCall(socket as never);
		await quiet();
		expect([get(callLockViews), liveTracks('audio'), groupLockOf(TRIP)]).toEqual([{}, 0, null]);
		const before = group.said.length;
		await comes(group, TOM);
		await tick(5_000);
		expect(group.said.slice(before).filter(({ from }) => from === me)).toEqual([]);
	});

	test('into one that goes on: the sign stands, and then the first word goes out', async () => {
		const { group, me, socket } = app(), signs: string[] = [];
		const sam = await comes(group, SAM), ann = await comes(group, ANN);
		const stop = callLockViews.subscribe((all) => { if (all[TRIP]) signs.push(`${all[TRIP].state} ${me.sent.length}`); });
		incomingCall.set({ userId: SAM, username: 'Sam', isVideoCall: false, channelId: TRIP, channelName: 'Trip' } as never);
		await calling.answerCall(socket as never, SAM, false, { channelId: TRIP, channelName: 'Trip' });
		await until(() => me.voice.length || (speak(), false));
		stop();
		expect(JSON.parse(socket.all('call-answer')[0].lock)).toMatchObject({ hello: { device: 'mine' } });
		expect([signs[0], view()]).toEqual(['waiting 0', { state: 'locked' }]);
		for (const piece of me.sent) expect(piece.lock).toBeTruthy();
		await says();
		expect([sam.words.at(-1), ann.words.at(-1)]).toEqual([atob(MINE), atob(MINE)]);
	});

	test('somebody with an older app is in it: it is open, it says so first, and because of whom', async () => {
		const { group, me, socket } = app(), signs: string[] = [];
		const stop = callLockViews.subscribe((all) => { if (all[TRIP]) signs.push(`${all[TRIP].state} ${me.sent.length}`); });
		const tom = await comes(group, TOM, 'older'), sam = await comes(group, SAM);
		await calls(socket);
		await until(() => me.voice.length || (speak(), false));
		stop();
		expect([signs, view()]).toEqual([['open 0'], { state: 'open', why: 'older-app', who: TOM }]);
		expect([me.voice.at(-1).payload, me.voice.at(-1).lock]).toEqual([MINE, undefined]);
		expect(tom.heard.at(-1)).toMatchObject({ payload: MINE });
		expect([sam.state, localStorage.getItem(KEPT)]).toEqual(['open', null]);
	});

	test('where calls of this group were locked before, it asks, and until then nothing goes out', async () => {
		localStorage.setItem(KEPT, JSON.stringify([GROUP]));
		const { group, me, socket } = app();
		await comes(group, TOM, 'older');
		await calls(socket);
		for (let page = 0; page < 3; page++) await says();
		expect([view(), me.sent]).toEqual([{ state: 'ask', why: 'older-app', who: TOM }, []]);
		answerLock(TRIP, 'talkAnyway');
		await until(() => me.voice.length || (speak(), false));
		expect([view(), me.voice[0].lock]).toEqual([{ state: 'open', why: 'older-app', who: TOM }, undefined]);
	});

	test('an older server says nothing about the others: the call is open, and says why', async () => {
		const { group, me, socket } = app({ older: true });
		await comes(group, TOM, 'older');
		await calls(socket);
		await until(() => me.voice.length || (speak(), false));
		expect([view(), me.voice[0].lock]).toEqual([{ state: 'open', why: 'older-server' }, undefined]);
	});

	test('somebody who cannot lock it was here a moment ago and may be back: so it is open', async () => {
		const { group, socket } = app({ open: true }), tom = await comes(group, TOM, 'older');
		await comes(group, SAM);
		tom.leaves(true);
		await calls(socket);
		expect(view()).toEqual({ state: 'open', why: 'older-app' });
	});

	test('a device that can keep no key is not let in, and reads why', async () => {
		keys.device = null;
		const { group, me, socket } = app({ refuses: true });
		await comes(group, SAM);
		await expect(calls(socket)).rejects.toThrow('can’t keep a key');
		await quiet();
		expect(socket.all('call-initiate')[0].lock).toBe(false);
		expect([get(callOfflineNotice), get(outgoingCall), get(callLockViews), me.sent, liveTracks('audio')]).toEqual([expect.stringContaining('can’t keep a key'), null, {}, [], 0]);
	});

	test('whoever can hear it stands in the call, also when the server keeps quiet about them', async () => {
		const { group, socket } = app({ hides: ANN });
		await comes(group, SAM);
		const ann = await comes(group, ANN), names = () => callSessionManager.get(TRIP)?.participants.map(({ userId }) => userId).sort();
		await calls(socket);
		// Ann has heard that somebody came, and gives them her key. So she is here.
		await tick();
		expect(names()).toEqual(expect.arrayContaining([SAM, ANN]));
		// Who she is the server has not said either. So this side asks her, and then she gets its key.
		await tick(3_100);
		await says();
		expect([view(), ann.words.at(-1)]).toEqual([{ state: 'locked' }, atob(MINE)]);
	});

	test('the line drops: the call comes back with the same key, and only what is said over the new line counts', async () => {
		const { group, me, socket } = app();
		await calls(socket);
		const sam = await comes(group, SAM), [{ lock }] = socket.all('call-initiate'), { length } = group.said;
		lose(socket);
		me.leaves(true);
		await quiet();
		await tick(1_000);
		const next = me.over(connect());
		void callSocketInitialized(next as never);
		await until(() => next.all('wabidb-media').some(({ kind }) => kind === 'audio') || (speak(), false));
		expect(next.all('call-initiate')).toEqual([expect.objectContaining({ rejoin: true, lock })]);
		expect([view(), sam.state]).toEqual([{ state: 'locked' }, 'locked']);
		await says();
		expect(sam.words.at(-1)).toBe(atob(MINE));
		// Sam's device was not away: it has the key, and nobody has to hand out another.
		expect(group.said.slice(length).filter(({ words }) => words.keys)).toEqual([]);
		// What still comes over the old line is not for this call any more.
		socket.receive('group-call-participant-left', { channelId: TRIP, userId: SAM, stableUserId: SAM, socketId: sam.socket });
		await quiet();
		expect(view()).toEqual({ state: 'locked' });
	});

	test('somebody else’s line drops, and then this one too: both come back, and nobody here has to hand out another key', async () => {
		const { group, me, socket } = app();
		await calls(socket);
		await comes(group, SAM);
		const ann = await comes(group, ANN), { length } = group.said;
		ann.leaves(true);
		await tick(1_000);
		lose(socket);
		me.leaves(true);
		await tick(10_000);
		await ann.enters();
		const next = me.over(connect());
		void callSocketInitialized(next as never);
		await until(() => next.all('wabidb-media').some(({ kind }) => kind === 'audio') || (speak(), false));
		await tick();
		expect([view(), group.said.slice(length).filter(({ from, words }) => from === me && words.keys)]).toEqual([{ state: 'locked' }, []]);
	});

	test('who hangs up hears nothing more at once, and whose line drops has a moment to come back', async () => {
		const { group, me, socket } = app(), mine = () => group.said.filter(({ from, words }) => from === me && words.keys).length;
		await calls(socket);
		await comes(group, SAM);
		const ann = await comes(group, ANN), tom = await comes(group, TOM), before = mine();
		tom.leaves(true);
		await tick(1_000);
		expect(mine()).toBe(before);
		ann.leaves();
		await tick();
		expect(mine()).toBe(before + 1); // for Sam, who is the only one left
	});

	test('the lock listens at one connection at a time', async () => {
		const { group, socket } = app();
		await calls(socket);
		const sam = await comes(group, SAM);
		await groupLockOver(connect() as never);
		socket.receive('group-call-device-left', { channelId: TRIP, userId: SAM, socketId: sam.socket });
		await quiet();
		expect(view()).toEqual({ state: 'locked' });
	});

	test('the other group, and what the server says without a name or a connection, do nothing here', async () => {
		const { group, socket } = app();
		await calls(socket);
		const sam = await comes(group, SAM);
		for (const words of [{ channelId: 'other', userId: ANN, socketId: 'x', lock: null }, { channelId: TRIP, socketId: 'x', lock: null }, { channelId: TRIP, userId: ANN, lock: null }, { channelId: TRIP, userId: 'user-1', socketId: socket.id, lock: null }, null]) {
			socket.receive('group-call-device-joined', words);
			await quiet();
			expect(view()).toEqual({ state: 'locked' });
		}
		for (const words of [{ channelId: 'other', userId: SAM, socketId: sam.socket }, { channelId: TRIP, socketId: sam.socket }, { channelId: TRIP, userId: SAM }, null]) {
			socket.receive('group-call-device-left', words);
			await quiet();
			expect(view()).toEqual({ state: 'locked' });
		}
		const { words } = group.said.find(({ from }) => from === sam)!;
		for (const said of [{ sessionId: 'channel:other', userId: '3', senderSocket: 'x', words }, { sessionId: GROUP, senderSocket: 'x', words }, { sessionId: GROUP, userId: '3', words }, null]) {
			socket.receive('call-keys', said);
			await quiet();
			expect(view()).toEqual({ state: 'locked' });
		}
		// And several connections of theirs at once, as when somebody was taken out of the group.
		socket.receive('group-call-device-left', { channelId: TRIP, userId: SAM, socketIds: ['y', sam.socket] });
		await quiet();
		expect(view()).toEqual({ state: 'alone' });
	});

	test('when the call is over, nothing of it listens at the connection any more', async () => {
		const { group, socket } = app(), events = ['call-keys', 'group-call-participant-joined', 'group-call-device-joined', 'group-call-participant-left', 'group-call-device-left'];
		const listening = (): number[] => events.map((event) => (socket as any).listeners.get(event)?.size ?? 0), before = listening();
		await calls(socket);
		await comes(group, SAM);
		const meanwhile = listening();
		endGroupLock();
		expect([meanwhile, listening()]).toEqual([before.map((count) => count + 1), before]);
	});

	test('a call that has ended is not ended again by the next one, and an older one of another group ends with it', async () => {
		const { socket } = app();
		await calls(socket);
		endGroupLock('other');
		expect(groupLockOf(TRIP)).not.toBeNull();
		const first = groupLockOf(TRIP)!, page = { here() {}, cut() {} }, second = beginGroupLock('other', page);
		expect([groupLockOf(TRIP), groupLockOf('other') === second, get(callLockViews)]).toEqual([null, true, {}]);
		expect(await first.takes('call-offer', {}, SAM)).toBe(false);
		endGroupLock();
		expect(groupLockOf('other')).toBeNull();
	});

	test('words for more devices than the server takes at once go out in parts, and none over another line', async () => {
		const arrives = spyOn(GroupLock.prototype, 'arrives'), { socket } = app();
		await calls(socket);
		const line = arrives.mock.calls.at(-1)![0] as KeyLine, to = Object.fromEntries(Array.from({ length: 130 }, (_, at) => [`s${at}`, { ask: 1 as const }]));
		arrives.mockRestore();
		expect(line.say(to)).toBe(true);
		const sent = socket.all('call-keys').slice(-2);
		expect(sent.map((one) => [one.sessionId, Object.keys(one.to).length])).toEqual([[GROUP, 128], [GROUP, 2]]);
		expect(Object.assign({}, ...sent.map((one) => one.to))).toEqual(to);
		const { id } = socket, before = socket.sent.length;
		socket.id = 'another';
		expect(line.say(to)).toBe(false);
		socket.id = id;
		socket.connected = false;
		expect(line.say(to)).toBe(false);
		socket.connected = true;
		expect(socket.sent.length).toBe(before);
	});

	test('LiveKit has no lock: while it carries the call the sign says so, whatever the keys say', async () => {
		const { group, socket } = app();
		await calls(socket);
		await comes(group, SAM);
		await livekitCarries('other', true);
		expect(view()).toEqual({ state: 'locked' });
		await livekitCarries(TRIP, true);
		await comes(group, ANN);
		expect(view()).toEqual({ state: 'open', why: 'livekit' });
		await livekitCarries(TRIP, false);
		expect(view()).toEqual({ state: 'locked' });
	});

	test('a call that tries LiveKit first says so before anything goes that way, and no longer when it goes over the server after all', async () => {
		const signs: string[] = [], { group, me, socket } = app(), real = globalThis.fetch;
		const asks = spyOn(globalThis, 'fetch').mockImplementation(((input: string, how: RequestInit) => (String(input).includes('livekit') ? Promise.resolve(new Response('', { status: 503 })) : real(input, how))) as typeof fetch);
		localStorage.setItem(WAY, 'sfu-preferred');
		const stop = callLockViews.subscribe((all) => { if (all[TRIP]) signs.push(`${all[TRIP].why ?? all[TRIP].state} ${me.sent.length}`); });
		await calls(socket);
		await comes(group, SAM);
		await until(() => me.voice.length || (speak(), false));
		stop();
		asks.mockRestore();
		expect([signs.filter((sign) => sign.startsWith('livekit')), view()]).toEqual([['livekit 0'], { state: 'locked' }]);
	});
});

describe('who records the call of a group', () => {
	const names = (channelId = TRIP) => (get(groupCallRecordingParticipants)[channelId] ?? []).map(({ userId }) => userId);

	test('is said under the lock, both ways, and the server cannot take it back', async () => {
		const { group, socket } = app();
		await calls(socket);
		const sam = await comes(group, SAM);
		await until(() => sam.heard.length || (speak(), false));
		sam.lock!.recordsNow(true);
		await quiet();
		expect([names(), names('other')]).toEqual([[SAM], []]);
		applyRemoteRecordingPresence({ active: false, scope: 'group', channelIds: [TRIP], recorder: { userId: SAM } });
		expect(names()).toEqual([SAM]);

		recordsHere('group:other', 'one');
		await quiet();
		expect(sam.records).toEqual([]);
		recordsHere(`group:${TRIP}`, 'one');
		await quiet();
		expect(sam.records).toEqual([['user-1', true]]);
		recordsHere(null, 'one');
		await quiet();
		expect(sam.records.at(-1)).toEqual(['user-1', false]);
		sam.lock!.recordsNow(false);
		await quiet();
		expect(names()).toEqual([]);

		// Sam's page breaks off in the middle of it: nobody says that it has stopped.
		sam.lock!.recordsNow(true);
		await quiet();
		expect(names()).toEqual([SAM]);
		calling.endCall(socket as never);
		expect(names()).toEqual([]);
	});

	test('the line of who records drops for a moment: the sign stays, as long as the server goes on saying it', async () => {
		const { group, socket } = app(), server = (active: boolean) => applyRemoteRecordingPresence({ active, scope: 'group', channelIds: [TRIP], recorder: { userId: SAM } });
		await calls(socket);
		const sam = await comes(group, SAM);
		await until(() => sam.heard.length || (speak(), false));
		server(true);
		sam.lock!.recordsNow(true);
		await quiet();
		const seen: string[] = [], stop = groupCallRecordingParticipants.subscribe(() => { seen.push(names().join()); });
		socket.receive('group-call-participant-left', { channelId: TRIP, userId: SAM, stableUserId: SAM, socketId: sam.socket, dropped: true });
		await quiet();
		stop();
		expect(new Set(seen)).toEqual(new Set([SAM]));
		server(false);
		expect(names()).toEqual([]);
	});

	test('one that runs already when the call begins is said in it', async () => {
		const { group, socket } = app();
		recordsHere(`group:${TRIP}`, 'one');
		await calls(socket);
		const sam = await comes(group, SAM);
		await until(() => sam.records.length || (speak(), false));
		expect(sam.records).toEqual([['user-1', true]]);
	});
});

describe('the call of a group from device to device', () => {
	const last = <One>(list: One[]): One => list.at(-1)!;
	const used = (sdp: string) => FixturePeer.all.some(({ remoteDescription }) => (remoteDescription as { sdp?: string } | null)?.sdp === sdp);
	const open = () => FixturePeer.all.filter(({ connectionState }) => connectionState !== 'closed').length;

	test('each side signs for its end, for this one and in this call; one that was changed on the way is not used, and the call goes on', async () => {
		const { group, socket } = app();
		await calls(socket);
		const sam = await comes(group, SAM), ann = await comes(group, ANN);
		await until(() => socket.all('call-offer').length === 2);
		const offer = overTheWire(socket.all('call-offer').find(({ targetUserId, targetId }) => (targetUserId ?? targetId) === SAM).offer);
		expect([await ann.lock!.takes('call-offer', offer, 'user-1'), await sam.lock!.takes('call-offer', offer, 'user-1')]).toEqual([false, true]);
		await calling.handleCallAnswer(SAM, { ...await sam.lock!.signed('call-answer-sdp', { type: 'answer', sdp: 'theirs' } as const, 'user-1'), sdp: 'somebody else' } as never, TRIP);
		expect(used('somebody else')).toBe(false);
		await calling.handleCallAnswer(SAM, await sam.lock!.signed('call-answer-sdp', { type: 'answer', sdp: 'theirs', keepsConnection: true } as const, 'user-1') as never, TRIP);
		expect(used('theirs')).toBe(true);

		const theirs = await ann.lock!.signed('call-offer', { type: 'offer', sdp: 'from Ann', keepsConnection: true } as const, 'user-1');
		await calling.handleCallOffer(socket as never, ANN, 'Ann', { ...theirs, sdp: 'from nobody' } as never, TRIP);
		expect(used('from nobody')).toBe(false);
		await calling.handleCallOffer(socket as never, ANN, 'Ann', theirs as never, TRIP);
		await quiet();
		expect(used('from Ann')).toBe(true);
		expect(await ann.lock!.takes('call-answer-sdp', overTheWire(last(socket.all('call-answer-sdp')).answer), 'user-1')).toBe(true);
		expect([view(), get(calling.isInCall)]).toEqual([{ state: 'locked' }, true]);

		// That this device records goes out with a word of its own, to each of them.
		const before = socket.all('call-offer').length;
		recordsHere(`group:${TRIP}`, 'one');
		await quiet();
		expect(socket.all('call-offer').slice(before).map((one) => one.offer.lock.records)).toEqual([1, 1]);
	});

	test('a shared screen: only an answer that is signed for it connects it, and the same the other way', async () => {
		const { group, socket } = app();
		await calls(socket);
		const sam = await comes(group, SAM);
		await calling.startScreenShare(socket as never);
		const { requestId } = last(socket.all('start-screen-share'));
		await calling.createScreenShareOffer(socket as never, SAM, requestId);
		expect(await sam.lock!.takes(`webrtc-offer:${requestId}`, overTheWire(last(socket.all('webrtc-offer')).offer), 'user-1')).toBe(true);
		const answer = await sam.lock!.signed(`webrtc-answer:${requestId}`, { type: 'answer', sdp: 'their screen' } as const, 'user-1');
		await calling.handleScreenShareAnswer(SAM, { ...answer, sdp: 'somebody else' } as never, TRIP, requestId);
		expect(used('somebody else')).toBe(false);
		await calling.handleScreenShareAnswer(SAM, answer as never, TRIP, requestId);
		expect(used('their screen')).toBe(true);

		const theirs = await sam.lock!.signed('webrtc-offer:screen-1', { type: 'offer', sdp: 'screen-1' } as const, 'user-1');
		await calling.handleScreenShareOffer(socket as never, SAM, 'Sam', { ...theirs, sdp: 'from nobody' } as never, TRIP, 'screen-1');
		expect(used('from nobody')).toBe(false);
		await calling.handleScreenShareOffer(socket as never, SAM, 'Sam', theirs as never, TRIP, 'screen-1');
		expect(used('screen-1')).toBe(true);
		expect(await sam.lock!.takes('webrtc-answer:screen-1', overTheWire(last(socket.all('webrtc-answer')).answer), 'user-1')).toBe(true);
	});

	test('the last older app has left: some time later the call is locked, and only the connection that nobody signed for ends', async () => {
		const { group, me, socket } = app();
		const tom = await comes(group, TOM, 'older'), sam = await comes(group, SAM);
		await calls(socket);
		await calling.handleCallOffer(socket as never, TOM, 'Tom', { type: 'offer', sdp: 'from Tom', keepsConnection: true } as never, TRIP);
		await calling.handleCallOffer(socket as never, SAM, 'Sam', await sam.lock!.signed('call-offer', { type: 'offer', sdp: 'from Sam', keepsConnection: true } as const, 'user-1') as never, TRIP);
		await quiet();
		expect([used('from Tom'), used('from Sam'), view()?.state]).toEqual([true, true, 'open']);
		const before = open();
		// The lock hears that he has left, and the page does not: his end of the connection stands on.
		group.inside.delete(tom.socket);
		socket.receive('group-call-device-left', { channelId: TRIP, userId: TOM, socketId: tom.socket });
		await tick();
		await tick(44_000);
		expect([view()?.state, open()]).toEqual(['open', before]);
		await tick(1_500);
		await until(() => view()?.state === 'locked');
		expect(open()).toBe(before - 1);
		expect(FixturePeer.all.find(({ remoteDescription }) => (remoteDescription as { sdp?: string } | null)?.sdp === 'from Sam')!.connectionState).not.toBe('closed');
		const from = me.voice.length;
		await until(() => me.voice.length > from || (speak(), false));
		for (const piece of me.voice.slice(from)) expect(piece.lock).toBe(1);
		await until(() => sam.words.at(-1) === atob(MINE) || (speak(), false));
	});
});
