import { expect, test } from 'bun:test';
import { knowOldBotKeys, loadOldBotKeys, renewBotKey } from './botKeysAfterHandover';

const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const place = (status: number, body: unknown) => ({ server: 'https://chat.example', token: 't', fetch: answer(status, body) });

test('a list that is not understood is never shown as "no bots"', async () => {
	expect(await loadOldBotKeys(place(200, { bots: [{ botUserId: 7, username: 'greeter' }] }))).toEqual({ view: 'ready', bots: [{ id: 7, name: 'greeter' }] });
	expect(await loadOldBotKeys(place(200, { bots: [] }))).toEqual({ view: 'ready', bots: [] });
	expect((await loadOldBotKeys(place(200, { bots: [{ username: 'greeter' }] }))).view).toBe('error');
	expect((await loadOldBotKeys(place(200, null))).view).toBe('error');
	expect((await loadOldBotKeys(place(503, { type: 'service_unavailable' }))).view).toBe('unreadable');
	expect((await loadOldBotKeys(place(503, null))).view).toBe('error');
	expect((await loadOldBotKeys(place(404, null))).view).toBe('old');
	expect(await knowOldBotKeys(place(500, null))).toBe(false);
});

test('a new key: the password first, and an answer that got lost is said to be unsure', async () => {
	const proof = async () => 'proof';
	expect(await renewBotKey(place(200, { botToken: 'new' }), 7, 'p', proof)).toEqual({ outcome: 'done', key: 'new' });
	expect(await renewBotKey(place(500, null), 7, 'p', proof)).toEqual({ outcome: 'failed', text: 'bot_keys.unsure' });
	expect(await renewBotKey(place(409, { error: 'Not this one' }), 7, 'p', proof)).toEqual({ outcome: 'failed', text: 'bot_keys.refused', reason: 'Not this one' });
	const wrong = async () => { throw Object.assign(new Error('Invalid password'), { status: 401 }); };
	expect(await renewBotKey(place(200, {}), 7, 'p', wrong)).toEqual({ outcome: 'password', text: 'bot_keys.password_wrong' });
	const lost = async () => { throw new Error('network'); };
	expect((await renewBotKey(place(200, {}), 7, 'p', lost)).outcome).toBe('failed');
});
