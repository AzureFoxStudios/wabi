/** A room set to Live: what this device asks for and holds before, during and after a visit, and coming back to a room after a lost connection. The real connection code, a made-up server. */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import './prism'; // First: with the half-made page of the fixture around it, the highlighter takes it for a browser.
import { ME, SERVER, connect, settle, type FixtureSocket } from '../../test/callCoreFixture';

const unpinned: string[] = [];
mock.module('./pinDms', () => ({ setPinnedDm: (id: string, pinned: boolean) => { if (!pinned) unpinned.push(id); } }));

const { SocketManager } = await import('./socketConnectionCore');
const { channelFirstUnread, channelMessages, channelUnreadCounts, sendMessage, unreadCount } = await import('./messageStore');
const { channelHasMoreHistory, _forgetHistory } = await import('./messagePagination');
const { askAsMember, askingAgain, channels, currentChannel, deleteChannel, enterForBoard, joinChannel, persistLastChannel, readLastChannel, settingsAnswer, switchChannel, updateChannelSettings } = await import('./channelStore');
const { currentUser } = await import('./presenceStore');
const { performGroupOperation } = await import('./groupOperations');
const { insideRoom, onSentAway } = await import('./historyRuns');
const { createHistoryReader } = await import('./historyView');
const { goInto, goOutOf, visitOver } = await import('./liveVisit');
const { composerDrafts } = await import('./composerDraftState');
const { readerSelection } = await import('./readerWorkspace');
const { connected } = await import('./socketConnectionState');
const { roomsNotOpened } = await import('./roomsNotOpened');
const { toasts } = await import('./toast');

const ROOMS = [
	{ id: 'hall', name: 'hall', type: 'text', position: 0, createdAt: 0, autoDeleteAfter: '24h' },
	{ id: 'tonight', name: 'tonight', type: 'text', position: 1, createdAt: 0, autoDeleteAfter: 'live' }
];
const by = (who: number, id: string, more: object = {}) => ({ id, user: `user ${who}`, userId: `user-${who}`, color: '', text: id, timestamp: 1, type: 'text', ...more });
const held = (room: string) => (get(channelMessages)[room] ?? []).map((row) => row.id);
const answer = fetch;
const said = () => toasts.snapshot().current?.message;
/** The server's answers to the question to be let into #tonight, one after the other; the last one stays. */
function lets(...replies: (() => Promise<Response>)[]): void {
	globalThis.fetch = ((input: unknown) => String(input) !== `${SERVER}/api/channels/tonight/join` ? answer(input as string)
		: (replies.length > 1 ? replies.shift()! : replies[0])()) as typeof fetch;
}
/** The rooms the server lists when it is asked for them. */
function lists(rooms: object[]): void {
	globalThis.fetch = ((input: unknown) => String(input) === `${SERVER}/api/channels` ? Promise.resolve(Response.json({ channels: rooms })) : answer(input as string)) as typeof fetch;
}
const yes = async () => Response.json({ joined: true, channelId: 'tonight' });
const no = async () => Response.json({ error: 'This room is closed to you' }, { status: 403 });
const busy = async () => Response.json({}, { status: 503 });
const broken = async () => Response.json({ error: 'Internal server error' }, { status: 500 });
const silence = async () => { throw new TypeError('Failed to fetch'); };
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** Until it is so; on a slow machine that may take a moment. */
async function until(so: () => boolean): Promise<void> { for (let left = 400; left && !so(); left--) await wait(5); }

/** A connection on which the server has said hello, in #hall. */
async function arrive(rooms = ROOMS): Promise<FixtureSocket> {
	const socket = connect();
	const manager = new SocketManager() as any;
	manager.socketInstance = socket;
	manager.bindStateEventListeners(socket);
	socket.receive('init', { channels: rooms.map((room) => ({ ...room })), users: [], serverMembers: [] });
	await settle();
	return socket;
}

/** What the shell hears about rooms that are gone from the middle. */
const closed: unknown[] = [];
(globalThis as any).dispatchEvent = (event: CustomEvent) => { if (event.type === 'wabi-room-closed') closed.push(event.detail); return true; };

const views: { stop: () => void }[] = [];
/** A view that can read back. It goes after the test, whatever became of that. */
function view() {
	const reader = createHistoryReader({ container: () => null, following: () => true, follow() {} });
	views.push(reader);
	return reader;
}

let socket: FixtureSocket;
beforeEach(async () => {
	globalThis.fetch = answer;
	while (insideRoom('tonight')) goOutOf('tonight');
	channelMessages.set({});
	currentUser.set({ id: `user-${ME}`, dbUserId: ME, username: 'me' } as never);
	socket = await arrive();
	switchChannel('hall');
	await settle();
	socket.sent.length = closed.length = 0;
	toasts.clear();
});
const patience = { ...askingAgain };
afterEach(() => {
	for (const reader of views.splice(0)) reader.stop();
	Object.assign(askingAgain, patience);
});

test('at the door nothing is asked and nothing is held, and going in asks once', async () => {
	switchChannel('tonight');
	await settle();
	expect(socket.all('join-channel')).toEqual([]);
	// The server goes on telling who was in there once.
	socket.receive('message', { channelId: 'tonight', message: by(2, 'live_1') });
	expect(held('tonight')).toEqual([]);

	expect(await goInto('tonight')).toBe(true);
	expect(socket.all('join-channel')).toEqual(['tonight']);
	expect(get(channelHasMoreHistory).tonight).toBeUndefined();
	socket.receive('channel-messages', { channelId: 'tonight', messages: [by(2, 'live_1')], hasMore: false });
	socket.receive('message', { channelId: 'tonight', message: by(3, 'live_2') });
	expect(held('tonight')).toEqual(['live_1', 'live_2']);
	expect(get(channelHasMoreHistory).tonight).toBe(false);
});

test('after a visit nothing of it stays, and what is said then is counted but not held', async () => {
	switchChannel('tonight');
	await goInto('tonight');
	socket.receive('channel-messages', { channelId: 'tonight', messages: [by(2, 'live_1')], hasMore: false });
	goOutOf('tonight');
	expect(held('tonight')).toEqual([]);
	expect(get(channelHasMoreHistory).tonight).toBeUndefined();

	switchChannel('hall');
	const unread = get(channelUnreadCounts).tonight ?? 0;
	// Not for a moment either: whatever watches the messages, as a translator does, never gets to see it.
	const seen: string[] = [];
	const stop = channelMessages.subscribe((state) => { seen.push(...Object.values(state).flat().map((row) => row.id)); });
	socket.receive('message', { channelId: 'tonight', message: by(2, 'live_2') });
	stop();
	expect([held('tonight'), seen]).toEqual([[], []]);
	expect(get(channelUnreadCounts).tonight).toBe(unread + 1);
	// An answer to the visit that comes when it is over.
	socket.receive('channel-messages', { channelId: 'tonight', messages: [by(2, 'live_3')], hasMore: false });
	expect(held('tonight')).toEqual([]);
	// An ordinary room is as it always was.
	socket.receive('message', { channelId: 'hall', message: by(2, 'm1') });
	expect(held('hall')).toEqual(['m1']);
});

test('a long message of the visit that is open in the Reader is closed with it. One of another room is not', async () => {
	for (const [room, open] of [['tonight', false], ['hall', true]] as const) {
		await goInto('tonight');
		readerSelection.set({ title: 'The pond', post: { roomId: room, messageId: 'm1' } } as never);
		goOutOf('tonight');
		expect([room, get(readerSelection) !== null]).toEqual([room, open]);
	}
	readerSelection.set(null);
});

test('somebody who goes out again while the server is letting them in does not ask for what is said there', async () => {
	let letIn = () => {};
	lets(() => new Promise((done) => { letIn = () => done(Response.json({ joined: true, channelId: 'tonight' })); }));
	const going = goInto('tonight');
	await settle();
	goOutOf('tonight');
	letIn();
	await going;
	expect(socket.all('join-channel')).toEqual([]);
});

test('what is written inside says that nothing is kept there. If the room keeps its messages by now, its writer hears that', async () => {
	currentUser.set({ id: `user-${ME}`, dbUserId: ME, username: 'me' } as never);
	await goInto('tonight');
	for (const room of ['tonight', 'hall']) await sendMessage(room, 'good evening');
	const [inside, outside] = socket.all('message');
	expect([inside.live, 'live' in outside]).toEqual([true, false]);
	socket.receive('message-error', { channelId: 'tonight', clientMessageId: inside.clientMessageId, code: 'room_keeps_now', outcome: 'rejected', error: 'the English of the server' });
	expect(get(channelMessages).tonight.at(-1)).toMatchObject({
		text: 'good evening', deliveryState: 'failed', deliveryError: 'Not sent: This room keeps its messages now. Send it again if it may be kept.'
	});
});

test('words that did not go out are still there after the visit', async () => {
	await goInto('tonight');
	channelMessages.set({ tonight: [by(2, 'live_1'), by(ME, 'optimistic:a', { clientMessageId: 'a', deliveryState: 'failed' })] as never });
	goOutOf('tonight');
	expect(held('tonight')).toEqual(['optimistic:a']);
});

test('two views of one live room: the first to go leaves the other its words', async () => {
	await goInto('tonight');
	await goInto('tonight');
	// Each asks, so neither starts with an empty room.
	expect(socket.all('join-channel')).toEqual(['tonight', 'tonight']);
	socket.receive('channel-messages', { channelId: 'tonight', messages: [by(2, 'live_1')], hasMore: false });
	goOutOf('tonight');
	socket.receive('message', { channelId: 'tonight', message: by(3, 'live_2') });
	expect(held('tonight')).toEqual(['live_1', 'live_2']);
	goOutOf('tonight');
	expect(held('tonight')).toEqual([]);
});

test('after a lost connection a live room in a side panel hears again, but one nobody is in does not', async () => {
	await goInto('tonight');
	socket = await arrive();
	expect(socket.all('join-channel').sort()).toEqual(['hall', 'tonight']);
	goOutOf('tonight');
	socket = await arrive();
	expect(socket.all('join-channel')).toEqual(['hall']);
});

test('when a room stops being live the visit is over: its words go, and the room is asked for what it keeps', async () => {
	await goInto('tonight');
	await goInto('tonight');
	socket.receive('channel-messages', { channelId: 'tonight', messages: [by(2, 'live_1')], hasMore: false });
	channelMessages.update((state) => ({ ...state, tonight: [...state.tonight, by(ME, 'optimistic:a', { clientMessageId: 'a', deliveryState: 'failed' }) as never] }));
	channels.update((list) => list.map((room) => room.id === 'tonight' ? { ...room, autoDeleteAfter: '7d' } : room));
	// From now on it can be read back, so the view gets rows of its own, which begin with those of the room.
	const own = view().read('tonight');
	expect(held(own)).toEqual(['live_1', 'optimistic:a']);

	socket.sent.length = 0;
	visitOver('tonight');
	expect(said()).toBeUndefined();
	visitOver('tonight');
	// Said once, by the last of two views. What this person could not send is still theirs.
	expect(said()).toBe('This room keeps its messages from now on. What was said live is gone.');
	expect([held('tonight'), held(own)]).toEqual([['optimistic:a'], ['optimistic:a']]);
	// Whether this is all the room keeps, only its answer says: nobody claims that it is empty.
	expect(get(channelHasMoreHistory)[own]).toBeUndefined();
	await settle();
	expect(socket.all('join-channel')).toContain('tonight');
	socket.receive('channel-messages', { channelId: 'tonight', messages: [by(2, 'm1')], hasMore: true });
	socket.receive('message', { channelId: 'tonight', message: by(3, 'm2') });
	expect(held(own).filter((id) => id.startsWith('m'))).toEqual(['m1', 'm2']);
	expect(get(channelHasMoreHistory)[own]).toBe(true);
});

test('a quote and an open edit do not outlive the visit. The words that were not said yet do', async () => {
	const draft = (more: object) => ({ text: '', gifCaption: '', entities: [], files: [], spoiler: false, createAlbum: false, albumName: '', reply: null, editing: null, ...more });
	const kept = () => Object.fromEntries(composerDrafts.all().map(({ surface, value }) => [surface, [value.text, value.reply, value.editing]]));
	/** What a message field leaves when it closes. */
	const leaves = (surface: string, what: object) => { const field = composerDrafts.open('tonight', () => true, surface); field.save(draft(what) as never); field.release(); };
	leaves('main', { text: 'mine', reply: by(2, 'live_1') });
	leaves('panel', { text: 'said otherwise', editing: by(ME, 'live_2') });
	leaves('tray', { text: 'live_3', editing: by(ME, 'live_3') });
	await goInto('tonight');
	await goInto('tonight');
	goOutOf('tonight');
	await settle();
	// Somebody looks at the whiteboard of the room, say: the visit goes on.
	expect(kept()).toMatchObject({ main: ['mine', { id: 'live_1' }, null], panel: ['said otherwise', null, { id: 'live_2' }] });
	goOutOf('tonight');
	await settle();
	// What they were making of a message of theirs is new, and stays as words of their own. One that is as it was said goes.
	expect(kept()).toEqual({ main: ['mine', null, null], panel: ['said otherwise', null, null], tray: ['', null, null] });
	composerDrafts.clear();
});

test('a join that is refused, or gets no answer, says so; one the line swallowed waits for it', async () => {
	const join = (reply: () => Promise<Response>) => {
		toasts.clear();
		lets(reply);
		return goInto('tonight').finally(() => goOutOf('tonight'));
	};
	expect(await join(no)).toBe(false);
	expect(said()).toBe('This room is closed to you');
	for (const nothing of [silence, busy]) {
		expect(await join(nothing)).toBe(false);
		expect(said()).toBe('The server did not answer, so this room did not open. Try again in a moment.');
	}
	expect(await join(async () => { socket.connected = false; return silence(); })).toBe(true);
	expect(said()).toBeUndefined();
	expect(socket.all('join-channel')).toEqual([]);
});

test('after a lost connection a room on screen is asked for until the server answers', async () => {
	askingAgain.first = 5;
	await goInto('tonight');
	lets(busy, silence, yes);
	socket = await arrive();
	expect(socket.all('join-channel')).toEqual(['hall']);
	await until(() => socket.all('join-channel').length > 1);
	expect(socket.all('join-channel')).toEqual(['hall', 'tonight']);
	// Over in a moment: nobody hears about it.
	expect([said(), get(roomsNotOpened).tonight ?? false]).toEqual([undefined, false]);

	askingAgain.say = 0;
	// With nothing on screen the room itself says that its messages did not come.
	lets(silence, silence, silence, yes);
	socket = await arrive();
	expect([said(), get(roomsNotOpened).tonight]).toEqual([undefined, true]);
	await until(() => socket.all('join-channel').length > 1);
	expect(get(roomsNotOpened).tonight).toBe(false);

	// What is on screen looks as if it were all.
	socket.receive('channel-messages', { channelId: 'tonight', messages: [by(2, 'live_1')], hasMore: false });
	lets(silence, silence, silence, silence, yes);
	socket = await arrive();
	await until(() => Boolean(said()));
	expect(said()).toBe('The server has not answered yet, so messages can be missing here. Wabi keeps asking.');
	// Nobody is in there any more, so nobody asks.
	goOutOf('tonight');
	await wait(60);
	expect(socket.all('join-channel')).toEqual(['hall']);

	// So does a room in which nothing stands but what this person has just written.
	await goInto('tonight');
	channelMessages.set({ tonight: [by(ME, 'optimistic:a', { clientMessageId: 'a', deliveryState: 'sending' })] as never });
	toasts.clear();
	lets(silence, silence, silence, silence, yes);
	socket = await arrive();
	await until(() => Boolean(said()));
	expect(said()).toBe('The server has not answered yet, so messages can be missing here. Wabi keeps asking.');
});

test('a second view that is not let in just then leaves the first one asking', async () => {
	askingAgain.first = 20;
	await goInto('tonight');
	lets(busy);
	socket = await arrive();
	// Pressed in a side panel, which then stands at the door again.
	expect(await goInto('tonight')).toBe(false);
	goOutOf('tonight');
	expect(said()).toBe('The server did not answer, so this room did not open. Try again in a moment.');
	lets(yes);
	await until(() => socket.all('join-channel').length > 1);
	expect(socket.all('join-channel')).toEqual(['hall', 'tonight']);
	expect(get(roomsNotOpened).tonight).toBe(false);

	// Let in there, nobody asks a second time for the first one.
	lets(busy);
	socket = await arrive();
	lets(yes);
	expect(await goInto('tonight')).toBe(true);
	await wait(80);
	expect(socket.all('join-channel')).toEqual(['hall', 'tonight']);
});

test('a room that is only looked at from outside says that nothing came', async () => {
	channels.update((list) => list.map((room) => room.id === 'tonight' ? { ...room, autoDeleteAfter: '7d' } : room));
	for (const nothing of [silence, busy]) {
		lets(nothing);
		expect(await joinChannel('tonight')).toBe(true);
		// The preview says it. Nobody is asked again, and no other room hears of it.
		expect([get(roomsNotOpened).tonight, said()]).toEqual([true, undefined]);
	}
	lets(yes);
	await joinChannel('tonight');
	expect(get(roomsNotOpened).tonight).toBe(false);
});

test('a group they tried to leave just as the line went: with the next list nobody has to wonder whether it happened', async () => {
	const club = { ...ROOMS[0], id: 'group-club', name: 'Garden club', type: 'group', ownerId: 'user-2', members: [`user-${ME}`, 'user-2'], membershipRevision: '1' };
	const leave = () => performGroupOperation('leave', { channelId: club.id }).catch((error) => error.code);
	socket = await arrive([...ROOMS, club]);
	const tried = leave();
	socket.receive('disconnect', 'transport close');
	expect(await tried).toBe('OUTCOME_UNKNOWN');
	socket = await arrive([...ROOMS, club]);
	socket.connected = false;
	expect(await leave()).toBe('OFFLINE');
});

test('a room that was deleted or closed while the line was away leaves nothing behind', async () => {
	const away: string[] = [];
	const stop = onSentAway((room) => { away.push(room); });
	await goInto('tonight');
	socket.receive('channel-messages', { channelId: 'tonight', messages: [by(2, 'live_1')], hasMore: false });
	socket.receive('channel-messages', { channelId: 'hall', messages: [by(2, 'm1')], hasMore: false });
	// In a window of its own, so it stays on screen although the middle goes elsewhere.
	const own = view().read('hall');
	expect(held(own)).toEqual(['m1']);
	socket = await arrive([{ ...ROOMS[0], id: 'porch', name: 'porch' }]);
	expect([held('tonight'), held('hall'), held(own), away.sort()]).toEqual([[], [], [], ['hall', 'tonight']]);
	expect(socket.all('join-channel')).toEqual(['porch']);
	stop();
});

test('a room that is gone counts no more as unread, and after a sign-out none does', async () => {
	const counted = () => [get(channelUnreadCounts), get(unreadCount), get(channelFirstUnread)];
	channelUnreadCounts.set({ hall: 1, tonight: 3 });
	channelFirstUnread.set({ hall: 'm1', tonight: 'live_1' });
	unreadCount.set(4);
	socket = await arrive([ROOMS[0]]);
	expect(counted()).toEqual([{ hall: 1 }, 1, { hall: 'm1' }]);
	const manager = new SocketManager() as any;
	manager.keepMessagesFor('mira');
	expect(counted()).toEqual([{ hall: 1 }, 1, { hall: 'm1' }]);
	manager.keepMessagesFor(null);
	expect(counted()).toEqual([{}, 0, {}]);
});

test('the server lets somebody in, and then the messages do not come: a live room is over with that, any other says so', async () => {
	const away: string[] = [];
	const stop = onSentAway((room) => { away.push(room); });
	const words = "This room's messages didn't come.";
	await goInto('tonight');
	socket.receive('join-error', { channelId: 'tonight' });
	expect([away, said()]).toEqual([['tonight'], words]);
	stop();

	// What is on screen looks as if it were all. An empty room says it itself.
	for (const shows of [true, false]) {
		toasts.clear();
		_forgetHistory('hall');
		if (shows) socket.receive('channel-messages', { channelId: 'hall', messages: [by(2, 'm1')], hasMore: false });
		socket.receive('join-error', { channelId: 'hall' });
		await wait(20);
		expect([get(roomsNotOpened).hall, said()]).toEqual([true, shows ? words : undefined]);
	}
});

test('the open room is gone: its reader hears why another one is there. Whoever deletes it knows', async () => {
	const porch = { ...ROOMS[0], id: 'porch', name: 'the porch' };
	// While the line was away, so nobody can say whether it was deleted or closed.
	socket = await arrive([porch, ROOMS[1]]);
	expect([get(currentChannel), closed.splice(0)]).toEqual(['porch', [{ name: 'hall', deleted: false, another: true }]]);
	// Another room is missing, or none.
	socket = await arrive([porch]);
	socket = await arrive([porch, ...ROOMS]);
	expect([get(currentChannel), closed.splice(0)]).toEqual(['porch', []]);
	socket.receive('channel-deleted', { channelId: 'porch' });
	expect([get(currentChannel), closed.splice(0)]).toEqual(['hall', [{ name: 'the porch', deleted: true, another: true }]]);
	// A role was taken from them: the new list leaves the room out.
	socket = await arrive([porch, ...ROOMS]);
	lists([porch, ROOMS[1]]);
	socket.receive('channel-access-policy-updated', undefined);
	await until(() => get(currentChannel) !== 'hall');
	expect([get(currentChannel), closed.splice(0)]).toEqual(['porch', [{ name: 'hall', deleted: false, another: true }]]);
	switchChannel('hall');
	// The live connection is often faster than the answer to the request.
	socket = await arrive([porch, ...ROOMS]);
	const done = deleteChannel('hall');
	socket.receive('channel-deleted', { channelId: 'hall' });
	await done;
	expect([get(currentChannel), closed]).toEqual(['porch', []]);
});

test('their last room is gone: they hear it, and nobody claims that another one is shown', async () => {
	const kai = { ...ROOMS[0], id: 'dm-user-1-user-2', name: 'Kai', type: 'dm' };
	for (const left of [[], [kai]]) {
		lists(left);
		const ways: [() => unknown, boolean][] = [
			[() => socket.receive('channel-access-revoked', { channelId: 'hall' }), false],
			[() => socket.receive('channel-access-policy-updated', undefined), false],
			[() => socket.receive('channel-deleted', { channelId: 'hall' }), true],
			[() => arrive(left), false]
		];
		for (const [goes, deleted] of ways) {
			socket = await arrive([ROOMS[0], ...left]);
			switchChannel('hall');
			closed.length = 0;
			await goes();
			await until(() => get(currentChannel) !== 'hall');
			expect([get(currentChannel), closed]).toEqual([left[0]?.id ?? '', [{ name: 'hall', deleted, another: false }]]);
		}
	}
});

test('what is typed for a room stays on top until there is an answer. Without one the room is as the server said last', async () => {
	const patience = settingsAnswer.within;
	const hall = () => { const { name, forceSpoiler } = get(channels).find(({ id }) => id === 'hall')!; return [name, forceSpoiler]; };
	/** Somebody else has covered the pictures as well, and given the room another name. */
	const now = { name: 'kitchen', forceSpoiler: true };
	try {
		settingsAnswer.within = 40;
		for (const says of [
			() => socket.receive('channel-updated', { channelId: 'hall', ...now }),
			() => socket.receive('init', { channels: [{ ...ROOMS[0], ...now }, ROOMS[1]], users: [], serverMembers: [] }),
			() => { lists([{ ...ROOMS[0], ...now }, ROOMS[1]]); socket.receive('channel-access-policy-updated', undefined); }
		]) {
			socket = await arrive();
			const saved = updateChannelSettings('hall', { name: 'attic', forceSpoiler: true });
			says();
			await settle();
			expect([hall(), await saved, hall()]).toEqual([['attic', true], false, ['kitchen', true]]);
		}
	} finally { settingsAnswer.within = patience; }
});

test('what the server says of a time while a pick is on its way is newer than the answer, also when it is the one from before', async () => {
	let saved = () => {};
	globalThis.fetch = ((input: unknown) => String(input).endsWith('/retention') ? new Promise((done) => { saved = () => done(Response.json({})); }) : answer(input as string)) as typeof fetch;
	for (const says of [
		() => { for (const autoDeleteAfter of ['1h', '24h']) socket.receive('channel-updated', { channelId: 'hall', autoDeleteAfter }); },
		() => socket.receive('init', { channels: ROOMS.map((room) => ({ ...room })), users: [], serverMembers: [] })
	]) {
		const pick = updateChannelSettings('hall', { autoDeleteAfter: '1h' });
		await settle();
		says();
		saved();
		expect([await pick, get(channels).find(({ id }) => id === 'hall')!.autoDeleteAfter]).toEqual([true, '24h']);
	}
});

test('the rules of a voice room stand after a lost connection, until they have been asked for anew', async () => {
	const den = { id: 'den', name: 'den', type: 'voice', position: 2, createdAt: 0, autoDeleteAfter: null };
	const limit = () => get(channels).find(({ id }) => id === 'den')?.voiceSettings?.userLimit;
	globalThis.fetch = ((input: unknown) => String(input).endsWith('/api/voice-policy/den')
		? Promise.resolve(Response.json({ voiceSettings: { userLimit: 10 } })) : answer(input as string)) as typeof fetch;
	await arrive([...ROOMS, den] as typeof ROOMS);
	await until(() => limit() === 10);
	globalThis.fetch = answer;
	await arrive([...ROOMS, den] as typeof ROOMS);
	expect(limit()).toBe(10);
});

test('a private chat that is deleted takes its pin along. One that is only missing from the list keeps it', async () => {
	const chats = ['dm-user-1-user-2', 'dm-user-1-user-3'].map((id, position) => ({ id, name: id, type: 'dm', position, createdAt: 0, autoDeleteAfter: null }));
	socket = await arrive([...ROOMS, ...chats]);
	socket.receive('channel-messages', { channelId: 'dm-user-1-user-3', messages: [by(3, 'm1')], hasMore: false });
	// However late the server says it: the click that asked for it may have given up by then.
	socket.receive('dm-deleted', { channelId: 'dm-user-1-user-2' });
	socket = await arrive();
	await wait(10);
	expect([unpinned, held('dm-user-1-user-3')]).toEqual([['dm-user-1-user-2'], []]);
});

test('only a real no takes the views of a live room back to its door', async () => {
	askingAgain.first = 5;
	const away: string[] = [];
	const stop = onSentAway((room) => { away.push(room); });
	await goInto('tonight');
	// Its own trouble is no answer about this person.
	lets(broken, yes);
	socket = await arrive();
	await until(() => socket.all('join-channel').length > 1);
	expect([socket.all('join-channel'), away, said()]).toEqual([['hall', 'tonight'], [], undefined]);
	lets(busy, no);
	await arrive();
	expect(away).toEqual([]);
	await until(() => away.length > 0);
	expect([away, said()]).toEqual([['tonight'], 'This room is closed to you']);
	stop();
});

test('a join that hangs on the lost connection is not waited for on the next one, and ends nothing there', async () => {
	askingAgain.first = 5;
	let givesUp = () => {};
	lets(() => new Promise((_, no) => { givesUp = () => no(new TypeError('Failed to fetch')); }), busy, yes);
	void goInto('tonight');
	await settle();
	connected.set(true);
	connected.set(false);
	socket = await arrive();
	givesUp();
	await until(() => socket.all('join-channel').length > 1);
	expect(socket.all('join-channel')).toEqual(['hall', 'tonight']);
});

test('the open room stays open after a lost connection. The remembered one is where to begin', async () => {
	// Another tab went on to another room. That is where the next one begins: nobody has chosen anything since.
	persistLastChannel('tonight');
	socket = await arrive();
	expect([get(currentChannel), readLastChannel()]).toEqual(['hall', 'tonight']);
	currentChannel.set('gone');
	await arrive();
	expect(get(currentChannel)).toBe('tonight');
	// Its own room is gone, so there is another one to begin with.
	persistLastChannel('gone');
	await arrive();
	expect([get(currentChannel), readLastChannel()]).toEqual(['tonight', 'tonight']);
	// The first word of the server after signing in.
	persistLastChannel('hall');
	channels.set([]);
	await arrive();
	expect(get(currentChannel)).toBe('hall');
});

test('what only members are told is asked once more when the server has let this person in', async () => {
	const asked: string[] = [];
	let member = false;
	const ask = async () => { asked.push(member ? 'in' : 'door'); return member ? 'an AI reads along' : null; };
	const answered = askAsMember('tonight', ask, () => { asked.push('refused'); });
	await settle();
	expect(asked).toEqual(['door', 'refused']);
	member = true;
	await goInto('tonight');
	expect(await answered).toBe('an AI reads along');
	expect(asked).toEqual(['door', 'refused', 'in']);
	// Answered at once, there is no second question.
	await askAsMember('tonight', ask);
	await joinChannel('tonight');
	expect(asked).toHaveLength(4);
});

test('the whiteboard makes somebody at the door a member, and brings no word of the room', async () => {
	let joins = 0;
	lets(async () => { joins += 1; return yes(); });
	await enterForBoard('tonight');
	expect([joins, socket.all('join-channel')]).toEqual([1, []]);
	await goInto('tonight');
	await enterForBoard('tonight');
	await enterForBoard('hall');
	expect(joins).toBe(2);
});

test('a private chat set to Live has no door: it is asked for like any other', async () => {
	channels.update((list) => [...list, { id: 'dm-1', name: 'kai', type: 'dm', createdAt: 0, autoDeleteAfter: 'live' } as never]);
	await joinChannel('dm-1');
	expect(socket.all('join-channel')).toEqual(['dm-1']);
	socket.receive('channel-messages', { channelId: 'dm-1', messages: [by(2, 'live_1')], hasMore: false });
	expect(held('dm-1')).toEqual(['live_1']);
});
