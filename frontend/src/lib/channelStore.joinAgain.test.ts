import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';
import { RequestTimeoutError } from './apiRequest';
import { RoomNotReachedError } from './channelMembership';

const make = () => ({ id: 'one', sent: [] as string[], on() {}, off() {}, emit(_name: string, room: string) { this.sent.push(room); } });
let fakeSocket = make();
let answers: (Error | null)[] = [];
let asked = 0;
const toasts: string[] = [];
mock.module('./socketConnection', () => ({ socket: writable<any>(null), connected: writable(true), getSocket: () => fakeSocket }));
mock.module('$lib/wabidb', () => ({ getWabiDB: () => null }));
mock.module('./api', () => ({ createChannelApi: async () => null, deleteChannelApi: async () => {} }));
mock.module('./api/channelAccess', () => ({ ensureChannelMembership: async () => { asked++; const answer = answers.shift(); if (answer) throw answer; } }));
mock.module('./authSession', () => ({
	getAuthToken: () => 'one', getStoredDbUserId: () => '1', getStoredUsername: () => '1',
	authSessionGeneration: () => 0, onAuthSessionCleared: () => () => {}
}));
const addresses = await import('./serverUrl');
mock.module('./serverUrl', () => ({ ...addresses, getServerUrl: () => 'https://one.example', resolveServerUrl: () => ({ url: 'https://one.example' }) }));
mock.module('./openingSurfacePreference', () => ({ accountPreferenceKey: (...parts: string[]) => parts.join('|') }));
mock.module('./toast', () => ({ showToast: (words: string) => { toasts.push(words); } }));
mock.module('./groupAccess', () => ({ captureGroupAccess: () => () => true, groupMembership: { acceptsContent: () => true } }));
mock.module('./messagePagination', () => ({ _showsSomething: () => false }));
const { askingAgain, channels, currentChannel, joinChannel, whenWordsWait } = await import('./channelStore');
const { roomsNotOpened } = await import('./roomsNotOpened');

const realTimeout = globalThis.setTimeout;
let waiting: (() => void)[] = [];
const settle = () => new Promise<void>((done) => realTimeout(done, 0));
/** The pause before the next try is over. */
const later = async () => { const now = waiting; waiting = []; now.forEach((go) => go()); await settle(); };
beforeEach(() => {
	fakeSocket = make(); answers = []; asked = 0; toasts.length = 0; waiting = []; channels.set([]); currentChannel.set('room');
	globalThis.setTimeout = ((go: () => void) => { waiting.push(go); return 0; }) as unknown as typeof setTimeout;
});
afterEach(() => { globalThis.setTimeout = realTimeout; });

test('a room whose request got lost on the way is asked for again', async () => {
	answers = [new RequestTimeoutError(), new TypeError('Failed to fetch'), new RoomNotReachedError('Too many requests'), null];
	joinChannel('room');
	await settle(); await later(); await later(); await later();
	expect(fakeSocket.sent).toEqual(['room']);
	expect(toasts).toEqual([]);
	expect(get(roomsNotOpened).room).toBeFalsy();
});

test('a refusal is said at once and not asked again', async () => {
	answers = [new Error('You may not open this room')];
	joinChannel('room');
	await settle();
	expect(waiting).toHaveLength(0);
	expect(toasts).toEqual(['You may not open this room']);
	expect(get(roomsNotOpened).room).toBe(true);
});

test('while it is on screen it is asked for until it opens. After a while an empty one says so itself', async () => {
	const { say } = askingAgain;
	askingAgain.say = 0;
	answers = [...Array.from({ length: 10 }, () => new RequestTimeoutError()), null];
	joinChannel('room');
	await settle();
	for (let n = 0; n < 9; n++) await later();
	expect([asked, get(roomsNotOpened).room, toasts, fakeSocket.sent]).toEqual([10, true, [], []]);
	await later();
	expect([asked, get(roomsNotOpened).room, toasts, fakeSocket.sent]).toEqual([11, false, [], ['room']]);
	askingAgain.say = say;
});

test('a room nobody looks at any more is not asked for again', async () => {
	answers = [new RequestTimeoutError(), null];
	joinChannel('room');
	await settle();
	currentChannel.set('elsewhere');
	await later();
	expect([asked, toasts, fakeSocket.sent]).toEqual([1, [], []]);
});

test('asking again by hand, or a new connection, ends the older wish', async () => {
	answers = [new RequestTimeoutError(), null];
	joinChannel('room');
	await settle();
	joinChannel('room');
	await settle(); await later();
	expect(fakeSocket.sent).toEqual(['room']);

	answers = [new RequestTimeoutError(), null];
	joinChannel('room');
	await settle();
	fakeSocket = make();
	await later();
	expect(asked).toBe(3);
	expect(fakeSocket.sent).toEqual([]);
});

test('two views that open a room at the same moment ask for its messages once. One that comes later asks anew', async () => {
	await Promise.all([joinChannel('room'), joinChannel('room')]);
	expect(fakeSocket.sent).toEqual(['room']);
	await joinChannel('room');
	expect(fakeSocket.sent).toEqual(['room', 'room']);
	// So does everybody on a new connection.
	fakeSocket = make();
	await joinChannel('room');
	expect(fakeSocket.sent).toEqual(['room']);
});

test('a room that is deleted while Wabi waits is not asked for again, and nobody hears about it', async () => {
	channels.set([{ id: 'room', name: 'room', createdAt: 0, type: 'text' }]);
	answers = [new RequestTimeoutError(), new Error('Channel room not found')];
	joinChannel('room');
	await settle();
	channels.set([]);
	await later();
	expect(asked).toBe(1);
	expect(toasts).toEqual([]);
});

test('a room that nobody looks at is closed by now, and words wait for it: those say what became of them, and nobody hears it twice', async () => {
	const closed: string[] = [];
	whenWordsWait({ wait: () => true, noWay: (channelId) => { closed.push(channelId); } });
	try {
		for (const [room, once, said] of [['attic', false, 0], ['attic', true, 1], ['room', false, 1]] as const) {
			closed.length = toasts.length = 0;
			answers = [new Error('You may not open this room')];
			void joinChannel(room, once);
			await settle();
			expect([room, once, closed, toasts.length]).toEqual([room, once, [room], said]);
		}
	} finally { whenWordsWait({ wait: () => false, noWay() {} }); }
});
