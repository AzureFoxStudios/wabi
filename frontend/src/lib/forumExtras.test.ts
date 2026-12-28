import { describe, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { canGiveAward, readForumExtras } from './forumExtras';

let respond: (url: string, init?: RequestInit) => Response;
mock.module('$lib/authSession', () => ({ getAuthToken: () => 'fixture-token', onAuthSessionCleared: () => () => {} }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://fixture.invalid' }));
mock.module('./api/channelAccess', () => ({ fetchChannel: async (_channel: string, url: string, init?: RequestInit) => respond(url, init) }));
mock.module('./fileLinks/uploadLinkStore', () => ({ signUploadUrl: (url: string) => url }));
mock.module('./groupAccess', () => ({ groupMembership: { realm: () => {}, onContextChanged: () => () => {}, onRevoked: () => () => {} } }));
const { createForumWorkspace } = await import('./forumStore');

const answer = {
	labels: [{ name: 'Bug', about: 'Something broke.' }], canSetLabels: true, toGive: 1,
	people: { 7: { score: 7, useful: 2, solved: 1, awards: 1 } },
	awards: [{ id: 'a', threadId: 't', postId: 'p', givenBy: 5, why: 'Every path is there.', atMicros: 1, canRemove: false }]
};

describe('forum extras', () => {
	test('an award goes to somebody else, once per post, while there is one to give', () => {
		const extras = readForumExtras(answer);
		expect(canGiveAward(extras, 5, { post_id: 'q', author_user_id: 7 })).toBe(true);
		expect(canGiveAward(extras, 5, { post_id: 'p', author_user_id: 7 })).toBe(false);
		expect(canGiveAward(extras, 7, { post_id: 'q', author_user_id: 7 })).toBe(false);
		expect(canGiveAward({ ...extras, toGive: 0 }, 5, { post_id: 'q', author_user_id: 7 })).toBe(false);
		expect(canGiveAward(null, 5, { post_id: 'q', author_user_id: 7 })).toBe(false);
	});

	test('an older server has none of it, and the forum goes on', async () => {
		let extras = () => new Response('', { status: 404 });
		respond = (url) => (url.endsWith('/extras') ? extras() : Response.json({ threads: [] }));
		const forum = createForumWorkspace();
		await forum.loadThreads('forum');
		await forum.loadExtras('forum');
		expect(get(forum.forumExtrasStore)).toBeNull();
		expect(get(forum.forumErrorStore)).toBeNull();
		extras = () => Response.json(answer);
		await forum.loadExtras('forum');
		expect(get(forum.forumExtrasStore)?.people['7'].score).toBe(7);
		// Another forum does not show the labels of the last one.
		await forum.loadThreads('other');
		expect(get(forum.forumExtrasStore)).toBeNull();
		forum.dispose();
	});

	test("a refused award says the server's reason, and one that worked is there at once", async () => {
		let given = false;
		respond = (url, init) => {
			if (url.endsWith('/award')) return init?.body === '{"why":"Great"}' && !given ? ((given = true), Response.json({ id: 'b' })) : Response.json({ error: 'You gave this post an award already' }, { status: 409 });
			return Response.json(url.endsWith('/extras') ? { ...answer, toGive: given ? 0 : 1 } : { threads: [] });
		};
		const forum = createForumWorkspace();
		await forum.loadThreads('forum');
		expect(await forum.giveAward('forum', 't', 'q', 'Great')).toBe(true);
		expect(get(forum.forumExtrasStore)?.toGive).toBe(0);
		expect(await forum.giveAward('forum', 't', 'q', 'Great')).toBe(false);
		expect(get(forum.forumErrorStore)).toBe('You gave this post an award already');
		forum.dispose();
	});
});
