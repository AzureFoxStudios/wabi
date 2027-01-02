import { test, expect, mock } from 'bun:test';
import { get } from 'svelte/store';
let respond: (url: string, init?: RequestInit) => Promise<Response>;
mock.module('$lib/authSession', () => ({ getAuthToken: () => 'fixture-token', onAuthSessionCleared: () => () => {} }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://fixture.invalid' }));
mock.module('./api/channelAccess', () => ({ fetchChannel: (_channel: string, url: string, init?: RequestInit) => respond(url, init) }));
mock.module('./fileLinks/uploadLinkStore', () => ({ signUploadUrl: (url: string) => url }));
mock.module('./groupAccess', () => ({ groupMembership: { realm: () => {}, onContextChanged: () => () => {}, onRevoked: () => () => {} } }));
const { createForumWorkspace, extractForumAttachments, stripForumImageMarkdown, withRepliesOf } = await import('./forumStore');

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

const counted = (facts: Record<string, unknown> = {}) => ({ ...row('starter', true), reply_count: 0, last_reply_at_micros: null, last_reply_user_id: null, has_solution: false, ...facts });
const facts = (w: Awaited<ReturnType<typeof open>>) => {
	const [thread] = get(w.forumThreadsStore);
	return [thread.reply_count, thread.last_reply_at_micros, thread.last_reply_user_id, thread.has_solution];
};

test('the row of a thread says what its open replies say: after loading, a look, an answer and a removal', async () => {
	threads = [counted()]; posts = [row('starter', true)];
	respond = serve;
	const w = createForumWorkspace();
	await w.loadThreads('forum');
	expect(facts(w)).toEqual([0, undefined, undefined, false]);
	posts = [...posts, { ...row('a'), author_user_id: 3, created_at_micros: 5 }, { ...row('b'), author_user_id: 4, created_at_micros: 7, is_solution: true } as never];
	await w.loadPosts('forum', 'thread');
	expect(facts(w)).toEqual([2, 7, 4, true]);
	respond = (_url, init) => json(init?.method === 'POST' ? { ...row('mine'), author_user_id: 9, created_at_micros: 9 } : { deleted: true });
	await w.createPost('forum', 'thread', 'mine');
	expect(facts(w)).toEqual([3, 9, 9, true]);
	await w.deleteForumPost('forum', 'thread', 'b');
	expect(facts(w)).toEqual([2, 9, 9, false]);
	w.dispose();
});

test('an older server that never counted stays without a count, and so does a thread that is not all here', () => {
	const old = row('starter', true) as never;
	expect(withRepliesOf(old, [row('starter', true), row('a')] as never)).toBe(old);
	const known = counted({ reply_count: 4 }) as never;
	expect(withRepliesOf(known, undefined)).toBe(known);
	expect(withRepliesOf(known, [row('a')] as never)).toBe(known);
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

test('a picture between hidden marks stays in the text, where it is covered', () => {
	const body = 'It was ||her ![ring](/uploads/ring.png)||.\n\n![the lake](/uploads/lake.png)\n![||key||](/uploads/key.png)';
	expect(extractForumAttachments(body).map(({ url, name }) => [url, name])).toEqual([['/uploads/lake.png', 'the lake'], ['/uploads/key.png', '•••']]);
	expect(stripForumImageMarkdown(body)).toBe('It was ||her ![ring](/uploads/ring.png)||.');
	const typed = 'See <span class="spoiler">![ring](/uploads/ring.png)</span>';
	expect(stripForumImageMarkdown(`${typed}\n\n![a](/uploads/a.png)`)).toBe(typed);
	expect(extractForumAttachments(`${typed}\n\n![a](/uploads/a.png)`).map((a) => a.url)).toEqual(['/uploads/a.png']);
	expect(stripForumImageMarkdown('![a](/uploads/a.png)\n\nNothing ![b](/uploads/b.png) hidden')).toBe('Nothing  hidden');
});

test('a picture in the words of a link stays in them', () => {
	const link = '[![map](https://img.example/a.png)](https://plan.example/)', body = `${link} and [the ![key](/uploads/key.png) room](https://plan.example/b)\n- [ ] ![b](/uploads/b.png)`;
	expect(extractForumAttachments(body).map(({ url }) => url)).toEqual(['/uploads/b.png']);
	expect(stripForumImageMarkdown(body)).toBe(`${link} and [the ![key](/uploads/key.png) room](https://plan.example/b)\n- [ ]`);
});

test('an empty list that failed to load is not a forum without threads', async () => {
	respond = () => json({}, 503);
	const w = createForumWorkspace(), loaded = () => get(w.forumThreadsLoadedStore);
	await w.loadThreads('forum');
	// Whoever closes the error has not loaded anything by that.
	w.forumErrorStore.set(null);
	expect(loaded()).toBe(false);
	threads = [];
	respond = serve;
	await w.refresh('forum');
	expect(loaded()).toBe(true);
	await w.loadThreads('other');
	expect(loaded()).toBe(true);
	w.dispose();
	expect(loaded()).toBe(false);
});
