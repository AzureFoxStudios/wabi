import { test, expect, mock } from 'bun:test';
import { get } from 'svelte/store';
let respond: (url: string, init?: RequestInit) => Promise<Response>;
mock.module('$lib/authSession', () => ({ getAuthToken: () => 'fixture-token', onAuthSessionCleared: () => () => {} }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://fixture.invalid' }));
mock.module('./api/channelAccess', () => ({ fetchChannel: (_channel: string, url: string, init?: RequestInit) => respond(url, init) }));
mock.module('./fileLinks/uploadLinkStore', () => ({ signUploadUrl: (url: string) => url }));
mock.module('./groupAccess', () => ({ groupMembership: { realm: () => {}, onContextChanged: () => () => {}, onRevoked: () => () => {} } }));
const { createForumWorkspace } = await import('./forumStore');

const row = (id: string, starter = false) => ({ post_id: id, thread_id: 'thread', channel_id: 'forum', author_user_id: 2, title: starter ? 'Title' : '', body: id, is_thread_starter: starter, created_at_micros: 1 });
const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
let threads = [row('starter', true)];
let posts = [row('starter', true)];
const serve = (url: string) => json(url.endsWith('/posts') ? { posts } : { threads });

async function open() {
	threads = [row('starter', true)]; posts = [row('starter', true)];
	respond = serve;
	const w = createForumWorkspace();
	await w.loadThreads('forum');
	w.forumSelectedThreadIdStore.set('starter');
	await w.loadPosts('forum', 'thread');
	return w;
}
const shown = (w: Awaited<ReturnType<typeof open>>) => get(w.forumPostsByThreadStore).get('thread')!.map((p) => p.post_id);

test('an open thread shows what somebody else wrote, and the list shows a new thread', async () => {
	const w = await open();
	posts = [...posts, row('answer')];
	threads = [{ ...row('other', true), thread_id: 'other' }, ...threads];
	await w.refresh('forum');
	expect(shown(w)).toEqual(['starter', 'answer']);
	expect(get(w.forumThreadsStore).map((t) => t.post_id)).toEqual(['other', 'starter']);
	expect(get(w.forumSelectedThreadIdStore)).toBe('starter');
	w.dispose();
});

test('nothing new leaves the page exactly as it is', async () => {
	const w = await open();
	const before = [get(w.forumThreadsStore), get(w.forumPostsByThreadStore)];
	await w.refresh('forum');
	expect(get(w.forumThreadsStore)).toBe(before[0] as never);
	expect(get(w.forumPostsByThreadStore)).toBe(before[1] as never);
	w.dispose();
});

test('a failed look keeps the page and says nothing', async () => {
	const w = await open();
	respond = () => json({}, 500);
	await w.refresh('forum');
	respond = () => Promise.reject(new Error('offline'));
	await w.refresh('forum');
	expect(shown(w)).toEqual(['starter']);
	expect(get(w.forumErrorStore)).toBeNull();
	expect(get(w.forumLoadingStore)).toBe(false);
	w.dispose();
});

test('a slow look never takes away or doubles the reader\'s own reply', async () => {
	const w = await open();
	let late!: (r: Response) => void;
	// The look started before the reply and answers after it.
	respond = (url, init) => init?.method === 'POST' ? json(row('mine'))
		: url.endsWith('/posts') ? new Promise((done) => { late = done; }) : serve(url);
	const look = w.refresh('forum');
	await new Promise((done) => setTimeout(done, 0));
	await w.createPost('forum', 'thread', 'mine');
	late(new Response(JSON.stringify({ posts })));
	await look;
	expect(shown(w)).toEqual(['starter', 'mine']);

	// The look brings the reply before the server's own acknowledgement does.
	let acknowledge!: (r: Response) => void;
	posts = [...posts, row('mine'), row('second')];
	respond = (url, init) => init?.method === 'POST' ? new Promise((done) => { acknowledge = done; }) : serve(url);
	const reply = w.createPost('forum', 'thread', 'second');
	await w.refresh('forum');
	acknowledge(new Response(JSON.stringify(row('second'))));
	await reply;
	expect(shown(w)).toEqual(['starter', 'mine', 'second']);
	w.dispose();
});

test('a look that stepped back, or met a thread still opening, says that one is still due', async () => {
	const w = await open();
	expect(await w.refresh('forum')).toBe(true);
	let late!: (r: Response) => void;
	respond = (url, init) => init?.method === 'POST' ? json(row('mine'))
		: url.endsWith('/posts') ? new Promise((done) => { late = done; }) : serve(url);
	const look = w.refresh('forum');
	await new Promise((done) => setTimeout(done, 0));
	await w.createPost('forum', 'thread', 'mine');
	late(new Response(JSON.stringify({ posts })));
	expect(await look).toBe(false);
	const opening = w.loadPosts('forum', 'thread');
	expect(await w.refresh('forum')).toBe(false);
	late(new Response(JSON.stringify({ posts: [...posts, row('mine')] })));
	await opening;
	respond = serve; posts = [...posts, row('mine')];
	expect(await w.refresh('forum')).toBe(true);
	// Signed out or elsewhere: nothing is due, so nobody asks again and again.
	w.dispose();
	expect(await w.refresh('forum')).toBe(true);
});

test('the list counts replies: as the server says, and the reader\'s own at once', async () => {
	threads = [{ ...row('starter', true), reply_count: 1 } as never]; posts = [row('starter', true), row('answer')];
	respond = (url, init) => init?.method === 'DELETE' ? json({ deleted: true }) : init?.method !== 'POST' ? serve(url)
		: json(url.endsWith('/vote') ? { ...row('starter', true), votes_up: 1 } : row('mine'));
	const w = createForumWorkspace();
	const count = () => get(w.forumThreadsStore).map((t) => t.reply_count);
	await w.loadThreads('forum');
	// Not opened yet: only the server knows how many there are.
	await w.createPost('forum', 'thread', 'mine');
	expect(count()).toEqual([1]);
	await w.loadPosts('forum', 'thread');
	await w.createPost('forum', 'thread', 'mine');
	expect(count()).toEqual([2]);
	await w.votePost('forum', 'thread', 'starter', 'up');
	expect(count()).toEqual([2]);
	await w.deleteForumPost('forum', 'thread', 'answer');
	expect(count()).toEqual([1]);
	w.dispose();
	// An older server says nothing, and nothing is made up.
	const old = await open();
	await old.createPost('forum', 'thread', 'mine');
	expect(get(old.forumThreadsStore)[0].reply_count).toBeUndefined();
	old.dispose();
});
