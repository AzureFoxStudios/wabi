import { expect, test } from 'bun:test';
import { loadAnnouncementAis, pickedIds, samePicked, saveAnnouncementAis } from './announcementAis';

const sent: { url: string; init: RequestInit }[] = [];
const place = (status: number, body: unknown) => ({
	server: 'https://wabi.example', token: 't',
	fetch: (async (url: string, init: RequestInit) => {
		sent.push({ url, init });
		return new Response(JSON.stringify(body), { status });
	}) as unknown as typeof fetch
});
const row = { id: 7, name: 'claude', allowed: true };

test('an older server has no list, and an unclear answer is no empty list', async () => {
	expect(await loadAnnouncementAis(place(404, {}), 'ch_1')).toBeNull();
	expect(await loadAnnouncementAis(place(200, { ais: [row, { id: 8, name: 'codex' }] }), 'ch_1')).toEqual([row, { id: 8, name: 'codex', allowed: false }]);
	for (const [status, body] of [[503, { error: 'x' }], [200, {}], [200, { ais: [{ name: 'claude' }] }]] as const) {
		await expect(loadAnnouncementAis(place(status, body), 'ch_1')).rejects.toThrow();
	}
});

test('a save sends only what changed here', async () => {
	sent.length = 0;
	const saved = await saveAnnouncementAis(place(200, { ais: [row] }), 'ch/1', [8, 9], [9, 7]);
	expect(pickedIds(saved)).toEqual([7]);
	expect(sent[0].url).toBe('https://wabi.example/api/server-center/announcement-ais/ch%2F1');
	expect([sent[0].init.method, JSON.parse(String(sent[0].init.body))]).toEqual(['PUT', { add: [7], remove: [8] }]);
	await expect(saveAnnouncementAis(place(404, {}), 'ch_1', [], [7])).rejects.toThrow();
	await expect(saveAnnouncementAis(place(400, { error: 'x' }), 'ch_1', [], [7])).rejects.toThrow();
});

test('the order of the picks is no change', () => {
	expect([samePicked([1, 2], [2, 1]), samePicked([1], [1, 2]), samePicked([], [])]).toEqual([true, false, true]);
});
