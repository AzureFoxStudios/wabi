import { describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixturePeer, connect, keys, liveTracks, lose, speak, type FixtureSocket } from '../../test/callCoreFixture';
import { App, comes, lockedApp, MINE, overTheWire, quiet, says, share, tick, until, voices } from '../../test/callLockFixture';
import type { LockView } from './callLock/callLock';
import { device } from './callLock/testCall';
import { GROUP, type Person } from './callLock/testGroup';
import { Room } from './callLock/testRoom';

const { SocketManager } = await import('./socketConnectionCore');
const calling = await import('./calling_impl_core');
const { callSocketInitialized } = await import('./callSocketLifecycle');
const { callSessionManager } = await import('./callSessionManager');
const { groupMembership } = await import('./groupAccess');
const { disconnectWabidbCall } = await import('./callingWabidb');
const { lineOf } = await import('./callLine');
const { beginGroupLock, channelLockOf, channelLockOver, livekitCarries } = await import('./callLocks');
const { callLockViews, callOfflineNotice } = await import('./callingStateStores');
const { applyRemoteRecordingPresence, groupCallRecordingParticipants, recordsHere, voiceCallRecordingParticipants } = await import('./callRecordingPresence');
const { voiceChannelMembers } = await import('./presenceStore');

const ROOM = 'trip', WAY = 'wabi_call_transport_mode', KEPT = 'wabi.calls.locked:https://one.example|1';
const SAM = 'user-2', ANN = 'user-3', TOM = 'user-4';
const view = (room = ROOM): LockView | undefined => get(callLockViews)[room];
const callOf = (card: string): string => JSON.parse(card).hello.call;

/** The app in a voice room. In every other room of the server nobody is, and that one answers as well. */
class InRoom extends App {
	protected override readonly letsIn = ['voice-channel-join', 'voice-channel-subscribe'];
	constructor(readonly room: Room, readonly server: { older?: boolean; hides?: string } = {}) {
		super(room);
		const tell = (event: string, words: object) => this.socketOfIt.receive(event, { channelId: ROOM, ...words });
		Object.assign(this, { lock: {
			joined: (userId: string, socketId: string, lock: unknown) => { if (userId !== server.hides) tell('voice-channel-joined', { user: { userId, socketId, username: userId, lock } }); },
			left: (userId: string, [socketId]: string[]) => tell('voice-channel-user-left', { userId, socketId }),
			heard: (userId: string, senderSocket: string, words: unknown, lock?: unknown) => this.socketOfIt.receive('call-keys', { sessionId: GROUP, userId, senderSocket, words, lock }),
			cards: (cards: unknown) => tell('voice-channel-cards', { cards })
		} });
	}

	/** Everybody who is listed there. */
	get list(): object[] { return [...this.room.inside.values()].filter(({ user }) => user !== this.server.hides).map((one) => ({ userId: one.user, socketId: one.socket, username: one.user, ...(!this.server.older && { lock: this.room.about(one) }) })); }

	protected override asks(event: string, data: any, socket: FixtureSocket): void {
		super.asks(event, data, socket);
		const { room, server } = this;
		if (event === 'voice-channel-cards') room.line(this).wants(data.of);
		if (event === 'voice-channel-unsubscribe' && data.channelId === ROOM && this.online) this.leaves();
		if (!this.letsIn.includes(event)) return;
		const { channelId, requestId, lock } = data;
		queueMicrotask(() => {
			const there = channelId === ROOM ? [...room.inside.values()].filter((one) => one !== this) : [];
			socket.receive('voice-channel-admitted', { channelId, requestId, ...(!server.older && { with: there.filter(({ user }) => user !== server.hides).map((one) => [one.user, one.socket, room.about(one)]) }) });
			if (channelId !== ROOM) return;
			Object.assign(this, { card: lock ?? null, socket: socket.id, online: true });
			room.inside.set(socket.id, this);
			for (const one of there) one.lock?.joined(this.user, socket.id, room.about(this));
			socket.receive('voice-channel-state', { channelId, members: this.list });
		});
	}
}

function app(server: InRoom['server'] = {}): { room: Room; me: InRoom; socket: FixtureSocket } {
	const room = new Room(), me = new InRoom(room, server), socket = me.over(connect()), manager = new SocketManager() as any;
	share(room);
	manager.socketInstance = socket;
	manager.bindStateEventListeners(socket);
	groupMembership.beginConnection();
	groupMembership.finishInit(groupMembership.realm()!);
	return { room, me, socket };
}
async function joins(socket: FixtureSocket, id = ROOM, options?: { listenOnly: boolean }): Promise<void> {
	await calling.joinVoiceChannel(socket as never, id, options);
	await quiet();
}
const speaks = (me: App) => until(() => me.voice.length || (speak(), false));
/** Which keys went out to somebody, or to everybody. */
const given = ({ room, me }: { room: Room; me: InRoom }, to?: Person) => room.said.filter(({ from, to: socket, words }) => from === me && words.keys && (!to || socket === to.socket));
const listed = (room = ROOM) => (get(voiceChannelMembers)[room] ?? []).map(({ userId }) => userId).sort();

lockedApp(async () => {
	setSystemTime();
	calling.cleanupAllConnections();
	await disconnectWabidbCall();
	callOfflineNotice.set(null);
	recordsHere([], 'one');
	voiceChannelMembers.set({});
	for (const key of [KEPT, WAY]) localStorage.removeItem(key);
});

describe('a voice room', () => {
	test('is locked before the first word, for whoever is there, and the sign goes with the room', async () => {
		const { room, me, socket } = app(), sam = await comes(room, SAM), ann = await comes(room, ANN);
		await joins(socket);
		expect(JSON.parse(socket.all('voice-channel-join')[0].lock)).toMatchObject({ hello: { device: 'mine' } });
		expect([view(), given({ room, me })]).toEqual([{ state: 'locked' }, []]);
		await speaks(me);
		await until(() => ann.words.length);
		for (const piece of me.sent) expect(piece.lock).toBeTruthy();
		expect([sam.words.at(-1), ann.words.at(-1)]).toEqual([atob(MINE), atob(MINE)]);
		// Who hears this one for the first time gets its card with the key, and it asked for theirs.
		expect([socket.all('call-keys').every(({ card }) => card === 1), room.wanted.find(({ from }) => from === me)!.of.sort()]).toEqual([true, [sam.socket, ann.socket].sort()]);
		sam.says('from Sam');
		await until(() => voices().includes('2 from Sam'));
		expect([room.twice, localStorage.getItem(KEPT)]).toEqual([[], null]);

		await calling.leaveVoiceChannel(socket as never, ROOM);
		await quiet();
		expect([get(callLockViews), liveTracks('audio'), channelLockOf(ROOM)]).toEqual([{}, 0, null]);
		const before = socket.sent.length;
		await comes(room, TOM);
		sam.says('more');
		await tick(5_000);
		expect(socket.sent.slice(before).filter(([event]) => event === 'call-keys' || event === 'voice-channel-cards')).toEqual([]);
	});

	test('who only listens hands out nothing, hears everybody, and is told who speaks for the first time', async () => {
		const { room, me, socket } = app(), sam = await comes(room, SAM);
		await joins(socket, ROOM, { listenOnly: true });
		expect(JSON.parse(socket.all('voice-channel-subscribe')[0].lock)).toMatchObject({ hello: { device: 'mine' } });
		sam.says('hello');
		await until(() => voices().length);
		await tick(3_500);
		expect([voices(), view(), given({ room, me }), socket.all('voice-channel-cards'), me.sent.filter(({ payload }) => payload)]).toEqual([['2 hello'], { state: 'locked' }, [], [], []]);
	});

	test('somebody with an older app is in it: it says so first, because of whom, and then it is open; some time after they have left it is locked', async () => {
		const { room, me, socket } = app(), signs: string[] = [];
		const stop = callLockViews.subscribe((all) => { if (all[ROOM]) signs.push(`${all[ROOM].state} ${me.sent.length}`); });
		const tom = await comes(room, TOM, 'older'), sam = await comes(room, SAM);
		await joins(socket);
		await speaks(me);
		stop();
		expect([signs, view()]).toEqual([['open 0'], { state: 'open', why: 'older-app', who: TOM }]);
		expect([me.voice.at(-1).payload, me.voice.at(-1).lock]).toEqual([MINE, undefined]);
		expect([tom.heard.at(-1)?.payload, sam.words.at(-1)]).toEqual([MINE, atob(MINE)]);
		tom.leaves();
		await tick();
		await tick(9_000);
		expect(view()?.state).toBe('open');
		await tick(1_500);
		await until(() => view()?.state === 'locked');
		const from = me.voice.length;
		await until(() => me.voice.length > from || (speak(), false));
		for (const piece of me.voice.slice(from)) expect(piece.lock).toBe(1);
	});

	test('somebody with an older app comes while this one speaks: the sign changes, and then the first open piece goes out', async () => {
		const { room, me, socket } = app(), sam = await comes(room, SAM);
		await joins(socket);
		await speaks(me);
		await until(() => sam.words.length);
		const open = () => me.sent.filter(({ lock }) => !lock).length, signs: string[] = [];
		const stop = callLockViews.subscribe((all) => signs.push(`${all[ROOM]?.state} ${open()}`));
		await comes(room, TOM, 'older');
		await until(() => open() || (speak(), false));
		stop();
		expect([signs, view()]).toEqual([['locked 0', 'open 0'], { state: 'open', why: 'older-app', who: TOM }]);
	});

	test('a device that can keep no key comes in all the same, and then the room is open', async () => {
		keys.device = null;
		const { room, me, socket } = app(), sam = await comes(room, SAM);
		await joins(socket);
		await speaks(me);
		expect([socket.all('voice-channel-join')[0].lock, view(), sam.lock!.view]).toEqual([false, { state: 'open', why: 'no-key-here' }, { state: 'open', why: 'no-key-there', who: 'user-1' }]);
		expect(sam.words.at(-1)).toBe(atob(MINE));
	});

	test('an older server says nothing about the others: the room is open, and says why', async () => {
		const { room, me, socket } = app({ older: true });
		await comes(room, TOM, 'older');
		await joins(socket);
		await speaks(me);
		expect([view(), me.voice[0].lock]).toEqual([{ state: 'open', why: 'older-server' }, undefined]);
	});

	test('whoever can hear it stands in its list, also when the server leaves them out', async () => {
		const { room, me, socket } = app({ hides: ANN });
		await comes(room, SAM);
		const ann = await comes(room, ANN);
		await joins(socket);
		await speaks(me);
		expect([listed(), given({ room, me }, ann)]).toEqual([['user-1', SAM], []]);
		ann.says('hello'); // her key comes first, and with it that she is here
		await until(() => voices().includes('3 hello'));
		await tick();
		expect(listed()).toEqual(['user-1', SAM, ANN]);
		expect(callSessionManager.get(ROOM)?.participants.map(({ userId }) => userId)).toContain(ANN);
		await says();
		await until(() => ann.words.at(-1) === atob(MINE) || (speak(), false));
		// Who stands in it already is not written down anew.
		const before = get(voiceChannelMembers)[ROOM];
		await tick();
		expect(get(voiceChannelMembers)[ROOM]).toBe(before);
	});

	test('the line drops: the room comes back with the same lock, and somebody who was away for long with a new one', async () => {
		const { room, me, socket } = app(), sam = await comes(room, SAM);
		await joins(socket);
		await speaks(me);
		await until(() => sam.words.length);
		const first = callOf(socket.all('voice-channel-join')[0].lock);
		const back = async (away: number): Promise<FixtureSocket> => {
			lose(me.socketOfIt);
			me.leaves(true);
			setSystemTime(new Date(Date.now() + away));
			await tick(1_000);
			const next = me.over(connect());
			void callSocketInitialized(next as never);
			await until(() => next.all('wabidb-media').some(({ kind }) => kind === 'audio') || (speak(), false));
			const heard = sam.words.length;
			await until(() => sam.words.length > heard || (speak(), false));
			expect(view()).toEqual({ state: 'locked' });
			return next;
		};
		const second = await back(240_000);
		expect(room.twice).toEqual([]);
		const third = await back(301_000);
		expect(callOf(second.all('voice-channel-join')[0].lock)).toBe(first);
		expect(callOf(third.all('voice-channel-join')[0].lock)).not.toBe(first);
		// What still comes over an old line is not for this room any more.
		socket.receive('voice-channel-user-left', { channelId: ROOM, userId: SAM, socketId: sam.socket });
		second.receive('voice-channel-state', { channelId: ROOM, members: [] });
		await quiet();
		expect(view()).toEqual({ state: 'locked' });
	});

	test('a computer that has slept comes back as somebody new, although its line seems to have dropped only now', async () => {
		const { room, me, socket } = app();
		await comes(room, SAM);
		await joins(socket);
		const first = callOf(socket.all('voice-channel-join')[0].lock);
		for (let minute = 0; minute < 6; minute++) { setSystemTime(new Date(Date.now() + 60_000)); await tick(); }
		await joins(socket); // the button once more: this lock was here all the time
		expect(callOf(socket.all('voice-channel-join').at(-1).lock)).toBe(first);
		setSystemTime(new Date(Date.now() + 600_000));
		await tick();
		await tick();
		lose(socket);
		me.leaves(true);
		const next = me.over(connect());
		void callSocketInitialized(next as never);
		await until(() => next.all('voice-channel-join').length);
		expect(callOf(next.all('voice-channel-join')[0].lock)).not.toBe(first);
	});

	test('moved to another room: the lock of the first is over, and the other has its own', async () => {
		const { room, me, socket } = app(), sam = await comes(room, SAM);
		await joins(socket);
		await speaks(me);
		const first = channelLockOf(ROOM)!;
		me.leaves();
		await calling.handleForcedVoiceMove(socket as never, ROOM, 'other');
		await quiet();
		expect([channelLockOf(ROOM), view(), view('other')]).toEqual([null, undefined, { state: 'alone' }]);
		expect(await first.takes('webrtc-offer:1', {}, SAM)).toBe(false);
		const [{ lock }] = socket.all('voice-channel-join').filter(({ channelId }) => channelId === 'other');
		expect(callOf(lock)).not.toBe(callOf(socket.all('voice-channel-join')[0].lock));
		const before = sam.words.length;
		await says();
		expect(sam.words.length).toBe(before);
	});

	test('in two rooms at once: each has its own lock, and what is said of one does nothing in the other', async () => {
		const { room, me, socket } = app(), sam = await comes(room, SAM);
		await joins(socket);
		await joins(socket, 'other', { listenOnly: true });
		expect([view(), view('other')]).toEqual([{ state: 'locked' }, { state: 'alone' }]);
		socket.receive('voice-channel-joined', { channelId: 'other', user: { userId: TOM, socketId: 'tom', username: 'Tom', lock: null } });
		await quiet();
		expect([view(), view('other')]).toEqual([{ state: 'locked' }, { state: 'open', why: 'older-app', who: TOM }]);
		await speaks(me);
		await until(() => sam.words.length);
		for (const piece of me.sent) expect(piece.lock).toBeTruthy();
		// The call of a group comes on top, and takes the lock of neither.
		beginGroupLock('group', { here() {}, cut() {} });
		expect([channelLockOf(ROOM), channelLockOf('other'), channelLockOf('group')].map(Boolean)).toEqual([true, true, true]);
		await calling.leaveVoiceChannel(socket as never, 'other');
		expect([view(), view('other')]).toEqual([{ state: 'locked' }, undefined]);
	});

	test('when this page has left, nothing of the room listens at the connection any more', async () => {
		const { room, socket } = app(), events = ['call-keys', 'voice-channel-state', 'voice-channel-joined', 'voice-channel-user-left', 'voice-channel-cards', 'wabidb-pong'];
		const listening = (): number[] => events.map((event) => (socket as any).listeners.get(event)?.size ?? 0), before = listening();
		await joins(socket);
		await comes(room, SAM);
		const meanwhile = listening();
		await calling.leaveVoiceChannel(socket as never, ROOM);
		await quiet();
		expect([meanwhile.slice(0, 5), listening().slice(0, 5)]).toEqual([before.slice(0, 5).map((count) => count + 1), before.slice(0, 5)]);
		expect(meanwhile[5]).toBeGreaterThan(before[5]);
	});

	test('what the server says without a name, without a connection or about this one does nothing', async () => {
		const { room, me, socket } = app(), sam = await comes(room, SAM);
		await joins(socket);
		const tom = { userId: TOM, socketId: 'x', lock: null };
		for (const [event, words] of [
			['voice-channel-joined', { channelId: 'other', user: tom }], ['voice-channel-joined', { user: tom }], ['voice-channel-joined', { channelId: ROOM, user: { ...tom, userId: undefined } }],
			['voice-channel-joined', { channelId: ROOM, user: { ...tom, socketId: undefined } }], ['voice-channel-joined', { channelId: ROOM, user: { userId: 'user-1', socketId: socket.id, lock: null } }],
			['voice-channel-state', { channelId: 'other', members: [] }], ['voice-channel-state', { channelId: ROOM, members: [...me.list, { ...tom, userId: undefined }, { ...tom, socketId: undefined }] }],
			['voice-channel-user-left', { channelId: 'other', userId: SAM, socketId: sam.socket }], ['voice-channel-user-left', { channelId: ROOM, socketId: sam.socket }],
			['voice-channel-cards', null], ['voice-channel-cards', { channelId: 'other', cards: {} }], ['call-keys', null], ['call-keys', { sessionId: GROUP, userId: '3', words: {} }]
		] as const) {
			socket.receive(event, words);
			await quiet();
			expect([event, view()]).toEqual([event, { state: 'locked' }]);
		}
		socket.receive('voice-channel-state', { channelId: ROOM, members: me.list.filter((one: any) => one.userId !== SAM) });
		await quiet();
		expect(view()).toEqual({ state: 'alone' });
	});

	test('keys share the line with the voice: they are counted on it, and go on as soon as it has room', async () => {
		const { room, me, socket } = app(), line = lineOf(socket), counts = spyOn(line, 'took'), people: Person[] = [];
		for (let one = 2; one < 26; one++) people.push(await comes(room, `user-${one}`));
		let free = false;
		const hasRoom = spyOn(line, 'hasRoom').mockImplementation(() => free);
		await joins(socket);
		await speaks(me);
		await until(() => given({ room, me }).length || (speak(), false));
		const sizes = () => socket.all('call-keys').map(({ to }) => JSON.stringify(to).length);
		expect([given({ room, me }).length, counts.mock.calls.filter(([bytes]) => sizes().includes(bytes)).length]).toEqual([3, 1]);
		free = true;
		socket.receive('wabidb-pong', { mark: socket.all('wabidb-ping').at(-1).mark });
		await until(() => given({ room, me }).length === people.length);
		expect(new Set(given({ room, me }).map(({ to }) => to)).size).toBe(people.length);
		hasRoom.mockRestore();
		counts.mockRestore();
		// Nobody listens to the marks any more when the room is over.
		await calling.leaveVoiceChannel(socket as never, ROOM);
		const before = socket.all('wabidb-ping').length;
		line.tick();
		socket.receive('wabidb-pong', { mark: 1 });
		await quiet();
		expect(socket.all('wabidb-ping').length).toBeLessThanOrEqual(before + 1);
	});

	test('LiveKit has no lock: a room that tries it first says so before anything goes that way, and no longer when it goes over the server after all', async () => {
		const signs: string[] = [], { room, me, socket } = app(), real = globalThis.fetch;
		await comes(room, SAM);
		const asks = spyOn(globalThis, 'fetch').mockImplementation(((input: string, how: RequestInit) => (String(input).includes('livekit') ? Promise.resolve(new Response('', { status: 503 })) : real(input, how))) as typeof fetch);
		localStorage.setItem(WAY, 'sfu-preferred');
		const stop = callLockViews.subscribe((all) => { if (all[ROOM]) signs.push(`${all[ROOM].why ?? all[ROOM].state} ${me.sent.length}`); });
		await joins(socket);
		await speaks(me);
		stop();
		asks.mockRestore();
		expect([signs.filter((sign) => sign.startsWith('livekit')), view()]).toEqual([['livekit 0'], { state: 'locked' }]);
		await livekitCarries(ROOM, true);
		expect(view()).toEqual({ state: 'open', why: 'livekit' });
	});

	test('the file of the lock gets lost on the way: nobody is let in openly instead, and it says what to do', async () => {
		const { socket } = app(), over = spyOn(await import('./callLock/roomLock').then(({ RoomLock }) => RoomLock.prototype), 'card');
		over.mockImplementation(() => Promise.reject(new TypeError('Failed to fetch dynamically imported module: /lock.js')));
		await expect(calling.joinVoiceChannel(socket as never, ROOM)).rejects.toThrow('Failed to fetch');
		over.mockRestore();
		await quiet();
		expect([socket.all('voice-channel-join'), view(), channelLockOf(ROOM)]).toEqual([[], undefined, null]);
		expect(get(callOfflineNotice)).toBe('Could not join the voice room. Check your connection and try again.');
	});
});

describe('who records in a voice room', () => {
	const names = (room = ROOM) => (get(voiceCallRecordingParticipants)[room] ?? []).map(({ userId }) => userId);

	test('is said under the lock, both ways, only in the rooms that are recorded, and the server cannot take it back', async () => {
		const { room, me, socket } = app(), sam = await comes(room, SAM);
		await joins(socket);
		await speaks(me);
		await until(() => sam.words.length);
		sam.lock!.recordsNow(true);
		await until(() => names().length);
		expect([names(), names('other'), get(groupCallRecordingParticipants)]).toEqual([[SAM], [], {}]);
		applyRemoteRecordingPresence({ active: false, scope: 'channel', channelIds: [ROOM], recorder: { userId: SAM } });
		expect(names()).toEqual([SAM]);
		recordsHere(['other'], 'one');
		await quiet();
		expect(sam.records).toEqual([]);
		recordsHere(['other', ROOM], 'one');
		await until(() => sam.records.length);
		recordsHere([], 'one');
		await quiet();
		expect(sam.records).toEqual([['user-1', true], ['user-1', false]]);
		await calling.leaveVoiceChannel(socket as never, ROOM);
		expect(names()).toEqual([]);
	});

	test('the line of who records drops for a moment: the sign stays, as long as the server goes on saying it', async () => {
		const { room, me, socket } = app(), sam = await comes(room, SAM), server = (active: boolean) => applyRemoteRecordingPresence({ active, scope: 'channel', channelIds: [ROOM], recorder: { userId: SAM } });
		await joins(socket);
		await speaks(me);
		await until(() => sam.words.length);
		server(true);
		sam.lock!.recordsNow(true);
		await quiet();
		const seen: string[] = [], stop = voiceCallRecordingParticipants.subscribe(() => { seen.push(names().join()); });
		socket.receive('voice-channel-user-left', { channelId: ROOM, userId: SAM, socketId: sam.socket });
		await quiet();
		stop();
		expect(new Set(seen)).toEqual(new Set([SAM]));
		server(false);
		expect(names()).toEqual([]);
	});

	test('a recording that runs already is said in a room that is joined now', async () => {
		const { room, socket } = app(), sam = await comes(room, SAM);
		recordsHere([ROOM], 'one');
		await joins(socket, ROOM, { listenOnly: true });
		await tick(5_500);
		await until(() => sam.records.length);
		expect(sam.records).toEqual([['user-1', true]]);
	});
});

describe('a screen from device to device in a voice room', () => {
	const used = (sdp: string) => FixturePeer.all.some(({ remoteDescription }) => (remoteDescription as { sdp?: string } | null)?.sdp === sdp);

	test('only an answer that is signed for it connects it, and the same the other way', async () => {
		const { room, socket } = app(), sam = await comes(room, SAM);
		await joins(socket);
		await calling.startScreenShare(socket as never);
		const { requestId } = socket.all('start-screen-share').at(-1);
		await calling.createScreenShareOffer(socket as never, SAM, requestId);
		const event = `webrtc-offer:${requestId}`, offer = overTheWire(socket.all('webrtc-offer').at(-1).offer);
		await sam.lock!.takes(event, offer, 'user-1'); // his device asks for the card of the one who shows something
		await quiet();
		expect(await sam.lock!.takes(event, offer, 'user-1')).toBe(true);
		const answer = await sam.lock!.signed(`webrtc-answer:${requestId}`, { type: 'answer', sdp: 'their screen' } as const, 'user-1');
		await calling.handleScreenShareAnswer(SAM, { ...answer, sdp: 'somebody else' } as never, ROOM, requestId);
		expect(used('somebody else')).toBe(false);
		await calling.handleScreenShareAnswer(SAM, answer as never, ROOM, requestId);
		expect(used('their screen')).toBe(true);
	});

	test('the last older app has left: then the one that nobody signed for ends', async () => {
		const { room, socket } = app();
		const tom = await comes(room, TOM, 'older');
		await comes(room, SAM);
		await joins(socket);
		await calling.handleScreenShareOffer(socket as never, TOM, 'Tom', { type: 'offer', sdp: 'from Tom' } as never, ROOM, 'screen-1');
		await quiet();
		const theirs = () => FixturePeer.all.find(({ remoteDescription }) => (remoteDescription as { sdp?: string } | null)?.sdp === 'from Tom');
		expect([view()?.state, theirs()?.connectionState === 'closed']).toEqual(['open', false]);
		// The lock hears that he has left, and the page does not: his end of the connection stands on.
		room.inside.delete(tom.socket);
		channelLockOf(ROOM)!.left(TOM, [tom.socket]);
		await tick();
		await tick(10_500);
		await until(() => view()?.state === 'locked');
		expect(theirs()!.connectionState).toBe('closed');
	});
});

test('a lock is asked for its place on a line only as long as it is there', async () => {
	keys.device = await device('mine');
	expect(await channelLockOver('nowhere', connect() as never)).toBe(false);
});
