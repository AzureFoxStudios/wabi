import { afterEach, expect, test } from 'bun:test';
import { connected, socket } from './socketConnectionState';
import { ROOM_CHANGED, watchRoom, watchServer, type RoomWatch, type RoomWatchOptions } from './roomChanges';

type Handler = (payload?: unknown) => void;
function fakeSocket() {
	const handlers = new Map<string, Set<Handler>>();
	return {
		on: (event: string, fn: Handler) => { handlers.set(event, (handlers.get(event) ?? new Set()).add(fn)); },
		off: (event: string, fn: Handler) => { handlers.get(event)?.delete(fn); },
		say: (channelId: string, kind: string) => { for (const fn of handlers.get(ROOM_CHANGED) ?? []) fn({ channelId, kind }); },
		listeners: () => handlers.get(ROOM_CHANGED)?.size ?? 0
	};
}
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const GATHER = 10;
const settledTime = () => wait(GATHER * 4);

let watch: RoomWatch | undefined;
afterEach(() => { watch?.stop(); watch = undefined; socket.set(null); connected.set(false); });

function open(options: Partial<RoomWatchOptions> = {}) {
	const wire = fakeSocket();
	socket.set(wire);
	connected.set(true);
	const looks = { count: 0 };
	watch = watchRoom({
		kind: 'forum', channelId: () => 'here', busy: () => false,
		look: async () => { looks.count += 1; }, gatherMs: GATHER, fallbackMs: 60_000, ...options
	});
	return { wire, looks };
}

test('several changes close together lead to one look', async () => {
	const { wire, looks } = open();
	for (let i = 0; i < 12; i++) wire.say('here', 'forum');
	expect(looks.count).toBe(0);
	await settledTime();
	expect(looks.count).toBe(1);
	wire.say('here', 'forum');
	await settledTime();
	expect(looks.count).toBe(2);
});

test('another room, another page of this room and a damaged event are ignored', async () => {
	const { wire, looks } = open();
	wire.say('elsewhere', 'forum');
	wire.say('here', 'wiki');
	(wire.say as (a?: unknown, b?: unknown) => void)(undefined, undefined);
	await settledTime();
	expect(looks.count).toBe(0);
});

test('the room is the one on screen now, not the one the page opened with', async () => {
	let room = 'first';
	const { wire, looks } = open({ channelId: () => room });
	room = 'second';
	wire.say('first', 'forum');
	await settledTime();
	expect(looks.count).toBe(0);
	wire.say('second', 'forum');
	await settledTime();
	expect(looks.count).toBe(1);
});

test('a change during someone\'s own work waits, and is not lost', async () => {
	let busy = true;
	const { wire, looks } = open({ busy: () => busy });
	wire.say('here', 'forum');
	await settledTime();
	watch!.settled();
	await settledTime();
	expect(looks.count).toBe(0);
	busy = false;
	watch!.settled();
	await settledTime();
	expect(looks.count).toBe(1);
	// Nothing is due any more, so ending the next piece of work costs no request.
	watch!.settled();
	await settledTime();
	expect(looks.count).toBe(1);
});

test('a change while a look runs leads to one more, never two at once', async () => {
	let running = 0, most = 0, count = 0;
	const { wire } = open({ look: async () => { count += 1; most = Math.max(most, ++running); await wait(GATHER * 3); running -= 1; } });
	wire.say('here', 'forum');
	await wait(GATHER * 2);
	for (let i = 0; i < 5; i++) wire.say('here', 'forum');
	await wait(GATHER * 12);
	expect([count, most]).toEqual([2, 1]);
});

test('a look that was set aside is tried again; one that failed waits for the next occasion', async () => {
	const answers: (() => Promise<unknown>)[] = [async () => false, async () => true];
	let count = 0;
	const { wire } = open({ look: () => { count += 1; return answers.shift()!(); } });
	wire.say('here', 'forum');
	await wait(GATHER * 8);
	expect(count).toBe(2);
	answers.push(() => Promise.reject(new Error('offline')));
	wire.say('here', 'forum');
	await wait(GATHER * 8);
	expect(count).toBe(3);
});

test('an older server without the event: the slow look and a reconnect still bring changes', async () => {
	const { looks } = open({ fallbackMs: GATHER * 8 });
	await wait(GATHER * 12);
	expect(looks.count).toBe(1);
	watch!.stop();
	const again = open();
	connected.set(false);
	await settledTime();
	expect(again.looks.count).toBe(0);
	connected.set(true);
	await settledTime();
	expect(again.looks.count).toBe(1);
});

test('after something happened a page looks once more, in case the answer got lost, and then rarely', async () => {
	const real = setTimeout, slow: number[] = [];
	globalThis.setTimeout = ((run: () => void, ms = 0) => { if (ms < 1000) return real(run, ms); slow.push(ms); return real(run, GATHER * 3); }) as typeof setTimeout;
	try {
		const { looks } = open({ fallbackMs: 600_000 });
		await wait(GATHER * 5);
		expect(looks.count).toBeGreaterThan(0);
		expect(slow.slice(0, 2)).toEqual([60_000, 600_000]);
	} finally { watch?.stop(); globalThis.setTimeout = real; }
});

test('a look that waited for somebody\'s own work comes by itself when nobody says that it is done', async () => {
	let busy = true;
	const { wire, looks } = open({ busy: () => busy, fallbackMs: GATHER * 6 });
	wire.say('here', 'forum');
	await settledTime();
	expect(looks.count).toBe(0);
	busy = false;
	await wait(GATHER * 12);
	expect(looks.count).toBeGreaterThan(0);
});

test('a new connection is listened to, the old one is let go, and a closed page stops', async () => {
	const { wire, looks } = open();
	const next = fakeSocket();
	socket.set(next);
	expect([wire.listeners(), next.listeners()]).toEqual([0, 1]);
	next.say('here', 'forum');
	watch!.stop();
	await settledTime();
	expect([next.listeners(), looks.count]).toEqual([0, 0]);
});

test('a hidden window does not ask; it looks when it is shown again', async () => {
	const before = globalThis.document;
	const page = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
	(globalThis as { document?: unknown }).document = page;
	try {
		const { wire, looks } = open();
		wire.say('here', 'forum');
		await settledTime();
		expect(looks.count).toBe(0);
		page.visibilityState = 'visible';
		page.dispatchEvent(new Event('visibilitychange'));
		await settledTime();
		expect(looks.count).toBe(1);
		watch!.stop();
	} finally {
		(globalThis as { document?: unknown }).document = before;
	}
});

test('a page that listens for a word of the server asks when it comes and after a lost connection, and never by the clock', async () => {
	const heard = new Map<string, Handler>();
	socket.set({ on: (event: string, fn: Handler) => { heard.set(event, fn); }, off: (event: string) => { heard.delete(event); } });
	connected.set(true);
	let looks = 0;
	watch = watchServer({ event: 'addons-updated', look: async () => { looks += 1; }, gatherMs: GATHER });
	expect([...heard.keys()]).toEqual(['addons-updated']);
	await settledTime();
	expect(looks).toBe(0);
	heard.get('addons-updated')!({});
	await settledTime();
	expect(looks).toBe(1);
	connected.set(false);
	connected.set(true);
	await settledTime();
	expect(looks).toBe(2);
	watch.stop();
	expect(heard.size).toBe(0);
});
