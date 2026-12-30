/** A room set to Live: what this device asks for and holds before, during and after a visit. The real connection code, a made-up server. */
import { beforeEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { ME, SERVER, connect, settle, type FixtureSocket } from '../../test/callCoreFixture';

const { SocketManager } = await import('./socketConnectionCore');
const { channelMessages, channelUnreadCounts } = await import('./messageStore');
const { channelHasMoreHistory } = await import('./messagePagination');
const { channels, joinChannel, switchChannel } = await import('./channelStore');
const { currentUser } = await import('./presenceStore');
const { roomsInView } = await import('./historyRuns');
const { goInto, goOutOf, visitOver } = await import('./liveVisit');
const { toasts } = await import('./toast');

const ROOMS = [
	{ id: 'hall', name: 'hall', type: 'text', position: 0, createdAt: 0, autoDeleteAfter: '24h' },
	{ id: 'tonight', name: 'tonight', type: 'text', position: 1, createdAt: 0, autoDeleteAfter: 'live' }
];
const by = (who: number, id: string, more: object = {}) => ({ id, user: `user ${who}`, userId: `user-${who}`, color: '', text: id, timestamp: 1, type: 'text', ...more });
const held = (room: string) => (get(channelMessages)[room] ?? []).map((row) => row.id);
const answer = fetch;

/** A connection on which the server has said hello, in #hall. */
async function arrive(): Promise<FixtureSocket> {
	const socket = connect();
	const manager = new SocketManager() as any;
	manager.socketInstance = socket;
	manager.bindStateEventListeners(socket);
	socket.receive('init', { channels: ROOMS.map((room) => ({ ...room })), users: [], serverMembers: [] });
	await settle();
	return socket;
}

let socket: FixtureSocket;
beforeEach(async () => {
	globalThis.fetch = answer;
	while (roomsInView().includes('tonight')) goOutOf('tonight');
	channelMessages.set({});
	currentUser.set({ id: `user-${ME}`, dbUserId: ME, username: 'me' } as never);
	socket = await arrive();
	switchChannel('hall');
	await settle();
	socket.sent.length = 0;
	toasts.clear();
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
	socket.receive('message', { channelId: 'tonight', message: by(2, 'live_2') });
	expect(held('tonight')).toEqual([]);
	expect(get(channelUnreadCounts).tonight).toBe(unread + 1);
	// An answer to the visit that comes when it is over.
	socket.receive('channel-messages', { channelId: 'tonight', messages: [by(2, 'live_3')], hasMore: false });
	expect(held('tonight')).toEqual([]);
	// An ordinary room is as it always was.
	socket.receive('message', { channelId: 'hall', message: by(2, 'm1') });
	expect(held('hall')).toEqual(['m1']);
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

test('a room that is not live any more keeps what was said, and hears more', async () => {
	await goInto('tonight');
	socket.receive('channel-messages', { channelId: 'tonight', messages: [by(2, 'live_1')], hasMore: false });
	channels.update((list) => list.map((room) => room.id === 'tonight' ? { ...room, autoDeleteAfter: '7d' } : room));
	visitOver('tonight');
	socket.receive('message', { channelId: 'tonight', message: by(3, 'm2') });
	expect(held('tonight')).toEqual(['live_1', 'm2']);
});

test('a join that is refused, or gets no answer, says so; one the line swallowed waits for it', async () => {
	const said = () => toasts.snapshot().current?.message;
	const join = (reply: () => Promise<Response>) => {
		toasts.clear();
		globalThis.fetch = ((input: unknown) => String(input) === `${SERVER}/api/channels/tonight/join` ? reply() : answer(input as string)) as typeof fetch;
		return goInto('tonight').finally(() => goOutOf('tonight'));
	};
	expect(await join(async () => new Response(JSON.stringify({ error: 'This room is closed to you' }), { status: 403 }))).toBe(false);
	expect(said()).toBe('This room is closed to you');
	expect(await join(async () => { throw new TypeError('Failed to fetch'); })).toBe(false);
	expect(said()).toBe('The server did not answer, so this room did not open. Try again in a moment.');
	expect(await join(async () => { socket.connected = false; throw new TypeError('Failed to fetch'); })).toBe(true);
	expect(said()).toBeUndefined();
	expect(socket.all('join-channel')).toEqual([]);
});

test('a private chat set to Live has no door: it is asked for like any other', async () => {
	channels.update((list) => [...list, { id: 'dm-1', name: 'kai', type: 'dm', createdAt: 0, autoDeleteAfter: 'live' } as never]);
	await joinChannel('dm-1');
	expect(socket.all('join-channel')).toEqual(['dm-1']);
	socket.receive('channel-messages', { channelId: 'dm-1', messages: [by(2, 'live_1')], hasMore: false });
	expect(held('dm-1')).toEqual(['live_1']);
});
