import { beforeEach, expect, mock, test } from 'bun:test';
mock.module('./serverUrl', () => ({ getServerUrl: () => 'https://wabi.test' }));
const store = new Map<string, string>();
globalThis.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) } as unknown as Storage;
const { forumLanding, forumReadChanges, forumReadMarks, forumReadUpTo, markForumRead } = await import('./forumRead');
const reply = (post_id: string, created_at_micros: number, author_user_id = 1) => ({ post_id, created_at_micros, author_user_id });
beforeEach(() => store.clear());

test('a thread opens at the first unread reply of somebody else, else at the last one', () => {
	const replies = [reply('a', 10), reply('b', 20, 7), reply('c', 30), reply('d', 40)];
	expect(forumLanding(replies, undefined, 7)).toBeNull();
	expect(forumLanding([], 5, 7)).toBeNull();
	expect(forumLanding(replies, 10, 7)).toEqual({ postId: 'c', isNew: true });
	expect(forumLanding(replies, 40, 7)).toEqual({ postId: 'd', isNew: false });
});
test('the place only moves forward, per account, and old threads are let go', () => {
	markForumRead(7, 't', 20);
	markForumRead(7, 't', 10);
	expect([forumReadUpTo(7, 't'), forumReadUpTo(8, 't'), forumReadUpTo(7, 'x')]).toEqual([20, undefined, undefined]);
	for (let n = 0; n < 500; n++) markForumRead(7, `n${n}`, 1);
	expect([forumReadUpTo(7, 't'), forumReadUpTo(7, 'n499')]).toEqual([undefined, 1]);
	store.set([...store.keys()][0], 'broken');
	expect(forumReadUpTo(7, 'n499')).toBeUndefined();
});
test('a list of threads can follow what is read, per account', () => {
	let changes = 0;
	const stop = forumReadChanges.subscribe(() => { changes += 1; });
	markForumRead(7, 't', 20);
	markForumRead(7, 't', 10);
	expect(changes).toBe(2);
	expect([...forumReadMarks(7)]).toEqual([['t', 20]]);
	expect(forumReadMarks(8).size).toBe(0);
	stop();
});
