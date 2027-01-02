import { expect, test } from 'bun:test';
import en from './i18n/locales/en.json';
import { LOG_MOST, loadBotLog, loadBots } from './botLog';

const place = (status: number, body: unknown) => ({ server: 'https://chat.example', token: 't', fetch: (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch });

test('the list marks a bot that is switched off, and never hides one', async () => {
	expect(await loadBots(place(200, { bots: [{ botUserId: 4, username: 'asleep', switchedOff: true }, { botUserId: 7, username: 'zeta', switchedOff: false }] })))
		.toEqual({ view: 'ready', data: [{ id: 7, name: 'zeta', off: false }, { id: 4, name: 'asleep', off: true }] });
	expect((await loadBots(place(200, { bots: [{ username: 'x' }] }))).view).toBe('error');
	expect((await loadBots(place(404, null))).view).toBe('old');
	expect((await loadBots(place(403, { error: 'Owner only' }))).view).toBe('error');
});

test('the log: newest first, and nothing about whose private chat it was', async () => {
	const entries = [{ event: 'post', atMicros: 1, channelId: '12' }, { event: 'channel_granted', atMicros: 2, privateChat: true, actorUserId: 9 }];
	const answer = await loadBotLog(place(200, { entries, privateChatIds: 'masked' }), 7, 100);
	if (answer.view !== 'ready') throw new Error(answer.view);
	expect(answer.data.lines.map(({ at, place, by, room }) => [at, place, by, room])).toEqual([[2, 'private_chat', null, null], [1, null, null, '12']]);
	expect([answer.data.namesPrivateChats, answer.data.more]).toEqual([false, false]);
	expect((await loadBotLog(place(200, {}), 7, 100)).view).toBe('error');
});

test('more is offered while there may be more, up to what the server gives', async () => {
	const full = (count: number) => place(200, { entries: Array.from({ length: count }, () => ({ event: 'post', atMicros: 1 })) });
	const more = async (count: number, limit: number) => { const answer = await loadBotLog(full(count), 7, limit); return answer.view === 'ready' && answer.data.more; };
	expect([await more(100, 100), await more(99, 100), await more(LOG_MOST, LOG_MOST)]).toEqual([true, false, false]);
});

test('every event the server writes down has words', async () => {
	const events = ['created', 'token_rotated', 'address_renewed', 'disabled', 'unprompted_allowed', 'unprompted_removed', 'announcements_allowed', 'announcements_removed', 'read_only_set', 'read_only_lifted', 'renamed', 'picture_changed', 'sponsor_set', 'sponsor_cleared', 'sponsor_shared', 'sponsor_unshared', 'sponsors_reset',
		'workspace_write', 'workspace_write_refused', 'write_refused', 'post', 'post_refused', 'channel_granted', 'channel_revoked', 'ai_space_closed', 'ai_space_opened', 'ai_allowed', 'forum_post_edited', 'wiki_page_created', 'card_claimed'];
	const answer = await loadBotLog(place(200, { entries: events.map((event) => ({ event, atMicros: 1 })) }), 7, 100);
	if (answer.view !== 'ready') throw new Error(answer.view);
	expect(answer.data.lines.filter((line) => line.key === 'other')).toEqual([]);
	for (const { key } of answer.data.lines) expect((en.my_ai as Record<string, string>)[`did_${key}`]).toBeTruthy();
});
