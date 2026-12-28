import { afterEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { connected, socket } from '../socketConnectionState';

let account: number | null = 1;
let server = 'https://one.test';
let respond: (url: string) => Response;
const asked: string[] = [];
const clearers = new Set<(server: string) => void>();
mock.module('../authSession', () => ({
	getAuthToken: () => 'key', getStoredDbUserId: () => account,
	onAuthSessionCleared: (fn: (server: string) => void) => { clearers.add(fn); return () => clearers.delete(fn); }
}));
mock.module('../serverUrl', () => ({ getServerUrl: () => server }));
mock.module('../api/channelAccess', () => ({ fetchChannel: async (_: string, url: string) => { asked.push(url); return respond(url); } }));
const { followProjectNews, newsChanges, NO_NEWS } = await import('./news');
const { ROOM_CHANGED } = await import('../roomChanges');
type Lists = Parameters<typeof newsChanges>[0];

const NOW = 1_800_000_000_000_000;
const ago = (seconds: number) => NOW - seconds * 1_000_000;
const post = (more = {}) => ({
	threadId: 't', title: 'Which frame?', lines: [], authorUserId: 2, createdAtMicros: ago(900), editedAtMicros: null,
	votesUp: 1, votesDown: 0, replies: 0, repliers: [], lastReplyAtMicros: null, solved: false, ...more
});
const page = (more = {}) => ({
	pageId: 'p', title: 'Hanging plan', lines: [], authorUserId: 2, createdAtMicros: ago(900), editedAtMicros: null, editors: null, edits: 0, ...more
});
const picture = (id: string, more = {}) => ({
	id, url: '/uploads/a.png', mime: 'image/png', name: 'a.png', caption: null, spoiler: false, byUserId: 2, createdAtMicros: ago(900), comments: 0, pins: [] as [number, number][], ...more
});
const what = (before: Lists, after: Lists, watched = true) =>
	Object.fromEntries([...newsChanges(before, after, NOW, watched)].map(([key, change]) => [key, change.what.join('+')]));

test('the first read is the starting point', () => {
	expect(what({}, { posts: [post({ createdAtMicros: ago(1) })], pages: [page({ createdAtMicros: ago(1) })] })).toEqual({});
});

test('something plays when it just happened, and not when it happened while nobody looked', () => {
	const none = { posts: [], pages: [], pictures: [] };
	const made = (at: number) => ({ posts: [post({ createdAtMicros: at })], pages: [page({ createdAtMicros: at })], pictures: [picture('a', { createdAtMicros: at })] });
	expect(what(none, made(ago(2)))).toEqual({ 'post:t': 'new', 'page:p': 'new', a: 'new' });
	expect(what(none, made(ago(60)))).toEqual({});
	expect(what({ posts: [post()] }, { posts: [post({ replies: 1, lastReplyAtMicros: ago(1) })] })).toEqual({ 'post:t': 'reply' });
	expect(what({ posts: [post()] }, { posts: [post({ replies: 1, lastReplyAtMicros: ago(60) })] })).toEqual({});
	expect(what({ pages: [page()] }, { pages: [page({ edits: 1, editedAtMicros: ago(1) })] })).toEqual({ 'page:p': 'edit' });
	// The same save, read again.
	expect(what({ pages: [page({ editedAtMicros: ago(1) })] }, { pages: [page({ editedAtMicros: ago(1) })] })).toEqual({});
	// An old post further back than the server tells: a reply brings it up, but it is not new.
	expect(what(none, { posts: [post({ replies: 9, votesUp: 4, solved: true, lastReplyAtMicros: ago(1) })] })).toEqual({ 'post:t': 'reply' });
});

test('votes, a solution and comments have no time: they play only while somebody was looking', () => {
	const before = { posts: [post()], pictures: [picture('a', { comments: 6 })] };
	const after = { posts: [post({ votesUp: 3, votesDown: 1, solved: true })], pictures: [picture('a', { comments: 7 })] };
	expect(what(before, after)).toEqual({ 'post:t': 'solved+up+down', a: 'comment' });
	expect(what(before, after, false)).toEqual({});
	// Taken back: the number changes, and that is all.
	expect(what(after, before)).toEqual({});
});

test('a change tells how it was before', () => {
	const before = { pages: [page({ lines: ['40 rails'] })] };
	expect(newsChanges(before, { pages: [page({ lines: ['44 rails'], editedAtMicros: ago(1) })] }, NOW, true).get('page:p')?.before).toBe(before.pages[0]);
});

let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; socket.set(null); connected.set(false); account = 1; server = 'https://one.test'; asked.length = 0; });
function wire() {
	const handlers = new Set<(payload?: unknown) => void>();
	socket.set({ on: (event: string, fn: () => void) => { if (event === ROOM_CHANGED) handlers.add(fn); }, off: (_: string, fn: () => void) => { handlers.delete(fn); } });
	connected.set(true);
	return { say: (kind: string, channelId = 'plan') => { for (const fn of handlers) fn({ channelId, kind }); }, handlers };
}
let now: Record<string, unknown[]>;
/** Answers what was asked for, as the server does. */
const serve = (url: string) => {
	const kinds = new URL(url).searchParams.get('kinds')!.split(',');
	const lists = { forum: 'posts', wiki: 'pages', gallery: 'pictures' } as Record<string, string>;
	return new Response(JSON.stringify({ nowMicros: NOW, people: [{ id: 2, name: 'Ana', isBot: false }], ...Object.fromEntries(kinds.map((kind) => [lists[kind], now[lists[kind]]])) }));
};
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const looked = () => pause(1050);

test('an open Discussion hears of what is new, reads only what changed, and lets go when access ends', async () => {
	const { say, handlers } = wire();
	now = { posts: [post()], pages: [], pictures: [picture('a')] }; respond = serve;
	const store = followProjectNews('plan');
	stop = store.subscribe(() => {});
	await pause(120);
	expect(asked).toEqual(['https://one.test/api/projects/plan/news?kinds=forum,wiki,gallery']);
	expect(get(store)).toMatchObject({ posts: [{ threadId: 't' }], pictures: [{ id: 'a' }], changes: new Map(), arrived: null, people: [{ name: 'Ana' }] });

	now = { ...now, pictures: [picture('c', { createdAtMicros: ago(1) }), picture('b', { createdAtMicros: ago(2) }), picture('a')] };
	// Thirty people at once: one read for all of it.
	for (let turn = 0; turn < 30; turn++) say('gallery');
	say('tasks'); say('wiki', 'another');
	await looked();
	expect(asked.slice(1)).toEqual(['https://one.test/api/projects/plan/news?kinds=gallery']);
	expect([...get(store).changes.keys()]).toEqual(['c', 'b']);
	expect(get(store)).toMatchObject({ posts: [{ threadId: 't' }], arrived: { kind: 'gallery', n: 2 } });

	respond = () => new Response('{}', { status: 500 });
	say('gallery'); await looked();
	expect(get(store).pictures.length).toBe(3);
	respond = () => new Response('{}', { status: 403 });
	say('gallery'); await looked();
	expect(get(store)).toEqual(NO_NEWS);
	stop(); stop = undefined;
	expect(handlers.size).toBe(0);
});

test('signing out takes it off the screen, and a server from before this is not asked again', async () => {
	const { say } = wire();
	now = { posts: [post()], pages: [], pictures: [] }; respond = serve;
	const store = followProjectNews('plan');
	stop = store.subscribe(() => {});
	await pause(120);
	for (const clear of clearers) clear('https://two.test');
	expect(get(store).posts.length).toBe(1);
	for (const clear of clearers) clear(server);
	expect(get(store)).toEqual(NO_NEWS);
	stop();

	asked.length = 0;
	respond = () => new Response('{}', { status: 404 });
	stop = followProjectNews('plan').subscribe(() => {});
	await pause(120);
	say('forum'); await looked();
	expect(asked.length).toBe(1);
});

test('while a lot goes on it asks less often, and a server that is too busy is asked again a little later', async () => {
	// Time runs 20 times faster here.
	const wait = globalThis.setTimeout, clock = performance.now.bind(performance);
	globalThis.setTimeout = ((run: () => void, ms = 0) => wait(run, ms / 20)) as typeof setTimeout;
	performance.now = () => clock() * 20;
	try {
		const { say } = wire();
		now = { posts: [], pages: [], pictures: [] };
		const at: number[] = [];
		respond = (url) => { at.push(performance.now()); return serve(url); };
		stop = followProjectNews('plan').subscribe(() => {});
		for (let turn = 0; turn < 60; turn++) { say('gallery'); await new Promise((done) => wait(done, 10)); }
		const gaps = at.slice(1).map((one, index) => one - at[index]);
		expect(at.length).toBeGreaterThan(5);
		expect(Math.min(...gaps)).toBeGreaterThan(650);
		expect(Math.min(...gaps.slice(5))).toBeGreaterThan(1900);

		await new Promise((done) => wait(done, 200));
		let tries = 0;
		respond = (url) => ++tries === 1 ? new Response('{}', { status: 429 }) : serve(url);
		say('gallery');
		await new Promise((done) => wait(done, 700));
		expect(tries).toBe(2);
	} finally { globalThis.setTimeout = wait; performance.now = clock; }
});
