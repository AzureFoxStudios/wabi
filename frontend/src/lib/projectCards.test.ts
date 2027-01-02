import { afterEach, expect, mock, test } from 'bun:test';
import { get, readable } from 'svelte/store';
import { connected, socket } from './socketConnectionState';

let account: number | null = 1;
let server = 'https://one.test';
let respond: (url: string) => Response | Promise<Response>;
const joined: string[] = [];
const clearers = new Set<(server: string) => void>();
mock.module('./authSession', () => ({
	getAuthToken: (origin?: string) => `key of ${origin ?? server}`, getStoredDbUserId: () => account,
	onAuthSessionCleared: (fn: (server: string) => void) => { clearers.add(fn); return () => clearers.delete(fn); }
}));
mock.module('./serverUrl', () => ({ getServerUrl: () => server }));
mock.module('./api/channelAccess', () => ({ fetchChannel: async (id: string, url: string) => { joined.push(id); return respond(url); } }));
const { cardChanges, cardTime, cardsToShow, followCardArrivals, followProjectCards, frontCard, lingering, placeInTime, workerOf } = await import('./projectCards');
const { ROOM_CHANGED } = await import('./roomChanges');
type Card = Parameters<typeof workerOf>[0];

const card = (taskId: string, atMs: number, more: Partial<Card> = {}): Card => ({
	taskId, channelId: 'plan', title: taskId, status: 'todo', assigneeUserId: null, createdByUserId: 2,
	createdAtMicros: atMs * 1000, updatedAtMicros: atMs * 1000, revision: 1, isArchived: false, ...more
});
const ids = (cards: readonly Card[]) => cards.map((item) => item.taskId);
const realFetch = globalThis.fetch;
let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; socket.set(null); connected.set(false); globalThis.fetch = realFetch; account = 1; server = 'https://one.test'; joined.length = 0; });

function wire() {
	const handlers = new Set<(payload?: unknown) => void>();
	socket.set({ on: (event: string, fn: () => void) => { if (event === ROOM_CHANGED) handlers.add(fn); }, off: (_: string, fn: () => void) => { handlers.delete(fn); } });
	connected.set(true);
	return { say: (channelId: string, kind = 'tasks') => { for (const fn of handlers) fn({ channelId, kind }); }, handlers };
}
let rows: Card[] = [];
const people = [{ id: 1, name: 'Me', isBot: false }, { id: 2, name: 'Ana', isBot: false }, { id: 3, name: 'Kai', isBot: false }];
const serve = (url: string) => new Response(JSON.stringify(url.endsWith('/members') ? { members: people } : { tasks: rows }));
/** Longer than the 250 ms in which close changes are gathered. */
const looked = () => new Promise((done) => setTimeout(done, 330));

test('a card stands before the first message written after it, or at the end', () => {
	const cards = [card('a', 5), card('b', 15), card('c', 15), card('d', 40)];
	expect(placeInTime(cards, cardTime, [10, 20, 30]).map(ids)).toEqual([['a'], ['b', 'c'], [], ['d']]);
	expect(placeInTime(cards, cardTime, []).map(ids)).toEqual([['a', 'b', 'c', 'd']]);
	expect(placeInTime([], cardTime, [10]).map(ids)).toEqual([[], []]);
});

test('cards older than the loaded messages wait until those are loaded', () => {
	expect(placeInTime([card('a', 5), card('b', 15)], cardTime, [10, 20], true).map(ids)).toEqual([[], ['b'], []]);
	expect(placeInTime([card('a', 5)], cardTime, [], true).map(ids)).toEqual([['a']]);
});

test('cards newer than the loaded messages wait too, while the reader is far back', () => {
	const cards = [card('a', 5), card('b', 15), card('c', 25)];
	expect(placeInTime(cards, cardTime, [10, 20], true, true).map(ids)).toEqual([[], ['b'], []]);
	expect(placeInTime(cards, cardTime, [10, 20], true, false).map(ids)).toEqual([[], ['b'], ['c']]);
});

test('Activity keeps what it collected while it moves, and lets go when it stays closed', async () => {
	let starts = 0, ends = 0;
	const feed = lingering(readable(0, () => { starts++; return () => { ends++; }; }), 20);
	const leaveStage = feed.subscribe(() => {});
	leaveStage();
	const leaveDock = feed.subscribe(() => {});
	await new Promise((done) => setTimeout(done, 40));
	expect([starts, ends]).toEqual([1, 0]);
	leaveDock();
	await new Promise((done) => setTimeout(done, 40));
	expect([starts, ends]).toEqual([1, 1]);
});

test('cards put away leave the conversation, the rest stand in the order they were made', () => {
	expect(ids(cardsToShow([card('late', 9), card('gone', 1, { status: 'archived', isArchived: true }), card('aside', 2, { status: 'scrapped' }), card('early', 3)]))).toEqual(['early', 'late']);
});

test('the card something happened to last lies open, or else the newest', () => {
	const cards = [card('a', 1), card('b', 2), card('c', 3)];
	expect(frontCard(cards, null).taskId).toBe('c');
	expect(frontCard(cards, 'a').taskId).toBe('a');
	expect(frontCard(cards, 'in another place').taskId).toBe('c');
});

test('the stamp names whoever works on it, and only while it is being worked on', () => {
	expect(workerOf(card('a', 1, { status: 'in_progress', assigneeUserId: 3 }))).toBe(3);
	expect(workerOf(card('a', 1, { status: 'todo', assigneeUserId: 3 }))).toBeNull();
	expect(workerOf(card('a', 1, { status: 'done', assigneeUserId: 3 }))).toBeNull();
	expect(workerOf(card('a', 1, { status: 'in_progress' }))).toBeNull();
});

test('only a change after the first read lands or is stamped', () => {
	const claimed = card('a', 1, { status: 'in_progress', assigneeUserId: 3 });
	expect(cardChanges(null, [claimed])).toEqual({ landed: new Set(), stamped: new Set() });
	expect(cardChanges([card('a', 1)], [claimed, card('b', 2)])).toEqual({ landed: new Set(['b']), stamped: new Set(['a']) });
	expect(cardChanges([claimed], [claimed])).toEqual({ landed: new Set(), stamped: new Set() });
	expect(cardChanges([claimed], [{ ...claimed, assigneeUserId: 2 }]).stamped).toEqual(new Set(['a']));
});

test('an open Discussion gets a new card, then its stamp, and lets go when access ends', async () => {
	const { say, handlers } = wire();
	rows = [card('old', 1)]; respond = serve;
	const store = followProjectCards('plan');
	stop = store.subscribe(() => {});
	await looked();
	expect(ids(get(store).cards)).toEqual(['old']);
	expect(get(store).landed.size).toBe(0);
	rows = [card('old', 1), card('new', 2)];
	say('another'); say('plan', 'wiki'); await looked();
	expect(ids(get(store).cards)).toEqual(['old']);
	say('plan'); await looked();
	expect(get(store)).toMatchObject({ landed: new Map([['new', 0]]), latest: 'new', news: 1, people });
	rows = [card('old', 1), card('new', 2, { status: 'in_progress', assigneeUserId: 3 })];
	say('plan'); await looked();
	expect(get(store).stamped).toEqual(new Map([['new', 0]]));
	respond = () => new Response('{}', { status: 500 });
	say('plan'); await looked();
	expect(get(store).cards.length).toBe(2);
	respond = () => new Response('{}', { status: 403 });
	say('plan'); await looked();
	expect(get(store).cards).toEqual([]);
	stop(); stop = undefined;
	expect(handlers.size).toBe(0);
});

test('signing out takes the cards off the screen', async () => {
	wire(); rows = [card('old', 1)]; respond = serve;
	const store = followProjectCards('plan');
	stop = store.subscribe(() => {});
	await looked();
	for (const clear of clearers) clear('https://two.test');
	expect(get(store).cards.length).toBe(1);
	for (const clear of clearers) clear(server);
	expect(get(store).cards).toEqual([]);
});

test('Activity shows other people\'s cards made from now on, and never joins a project', async () => {
	const { say } = wire();
	const asked: string[] = [];
	globalThis.fetch = (async (url: string) => { asked.push(url); return serve(url); }) as unknown as typeof fetch;
	const store = followCardArrivals();
	stop = store.subscribe(() => {});
	await looked();
	expect(asked).toEqual([]);
	const now = 1_000_000;
	rows = [card('old', now - 60_000), card('new', now), card('mine', now, { createdByUserId: 1 })];
	say('plan'); await looked();
	const [first, ...rest] = get(store);
	expect(rest).toEqual([]);
	expect(first).toMatchObject({ channelId: 'plan', cards: [{ taskId: 'new' }], latest: 'new', people, landed: new Map([['new', 0]]), stamped: new Map() });
	// Claiming it brings it forward; an old card that is edited or claimed is still not new.
	rows = [card('old', now - 60_000, { status: 'in_progress', assigneeUserId: 3 }), card('new', now, { status: 'in_progress', assigneeUserId: 3 })];
	say('plan'); await looked();
	expect(get(store)).toMatchObject([{ cards: [{ taskId: 'new', assigneeUserId: 3 }], latest: 'new', stamped: new Map([['new', 0]]) }]);
	// What comes next lies open over it.
	rows = [card('old', now - 60_000, { updatedAtMicros: (now + 9) * 1000 }), card('new', now, { status: 'in_progress', assigneeUserId: 3 }), card('next', now + 5)];
	say('plan'); await looked();
	expect(get(store)).toMatchObject([{ cards: [{ taskId: 'new' }, { taskId: 'next' }], latest: 'next' }]);
	// Put away on the board, they leave; with the last one the project goes too.
	rows = rows.map((row) => ({ ...row, isArchived: true }));
	say('plan'); await looked();
	expect(get(store)).toEqual([]);
	rows = [card('later', now + 9)];
	say('plan'); await looked();
	expect(get(store)).toMatchObject([{ cards: [{ taskId: 'later' }] }]);
	expect(joined).toEqual([]);
	globalThis.fetch = (async () => new Response('{}', { status: 403 })) as unknown as typeof fetch;
	say('plan'); await looked();
	expect(get(store)).toEqual([]);
});

test('an edit heard first does not make old cards look new', async () => {
	const { say } = wire();
	globalThis.fetch = (async (url: string) => serve(url)) as unknown as typeof fetch;
	const store = followCardArrivals();
	stop = store.subscribe(() => {});
	rows = [card('a', 1000), card('b', 2000, { updatedAtMicros: 90_000_000 })];
	say('plan'); await looked();
	expect(get(store)).toEqual([]);
});

test('in a steady stream each card stops being due on its own time', async () => {
	const { say } = wire();
	rows = []; respond = serve;
	const store = followProjectCards('plan');
	stop = store.subscribe(() => {});
	await looked();
	for (let n = 1; n <= 5; n++) { rows = [...rows, card(`c${n}`, n)]; say('plan'); await looked(); }
	expect(get(store).landed.has('c1')).toBe(false);
	expect(get(store).landed.has('c5')).toBe(true);
	expect(get(store).news).toBe(1);
});

test('after a change of server Activity asks the new one, with that server\'s key only', async () => {
	const { say } = wire();
	const asked: string[] = [];
	globalThis.fetch = (async (url: string, init: RequestInit) => { asked.push(`${new URL(url).origin} ${(init.headers as Record<string, string>).Authorization}`); return serve(url); }) as unknown as typeof fetch;
	const store = followCardArrivals();
	stop = store.subscribe(() => {});
	rows = [card('new', 1000)];
	say('plan'); await looked();
	expect(get(store).length).toBe(1);
	asked.length = 0;
	say('plan');
	server = 'https://two.test';
	await looked();
	expect(asked).toEqual([]);
	say('plan'); await looked();
	expect(new Set(asked)).toEqual(new Set(['https://two.test Bearer key of https://two.test']));
});
