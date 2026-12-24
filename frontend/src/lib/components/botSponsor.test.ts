import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { loadSponsors, resetSponsors, setShared, setSponsor, SponsorError, sponsorRows, type SponsorEntry } from './botSponsor';

const members = [{ id: 1, name: 'owner', isBot: false }, { id: 2, name: 'hana', isBot: false }, { id: 7, name: 'ai', isBot: true }, { id: 8, name: 'other', isBot: true }];
const entry = (sponsorUserId: number, sharedProjectIds: string[] = []): SponsorEntry => ({ botUserId: 7, sponsorUserId, sponsorName: 'hana', sharedProjectIds });

function server(status: number, body: string) {
	const seen: { url: string; method?: string; body: unknown }[] = [];
	const fetch = async (url: string, init?: RequestInit) => {
		seen.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : null });
		return new Response(body, { status });
	};
	return { seen, place: { server: 'https://wabi.example', token: 't', fetch } };
}

describe('what is asked of the server', () => {
	test('paths and bodies are exact', async () => {
		const { seen, place } = server(200, '{}');
		await setSponsor(place, 7, 2);
		await setSponsor(place, 7, null);
		await setShared(place, 7, 'ch_1', true);
		await setShared(place, 7, 'ch_1', false);
		await resetSponsors(place);
		expect(seen.map(({ url, method, body }) => [method, url.replace('https://wabi.example/api/bot/', ''), body])).toEqual([
			['POST', 'sponsor', { botUserId: 7, sponsorUserId: 2 }],
			['POST', 'sponsor', { botUserId: 7, sponsorUserId: null }],
			['POST', 'sponsor/share', { botUserId: 7, channelId: 'ch_1', shared: true }],
			['POST', 'sponsor/share', { botUserId: 7, channelId: 'ch_1', shared: false }],
			['POST', 'sponsors/reset', {}]
		]);
	});
	test('a refusal keeps the server’s words, and an answer that makes no sense is an error', async () => {
		const refused = await setSponsor(server(400, '{"error":"Choose a registered member"}').place, 7, 3).catch((error) => error) as SponsorError;
		expect(refused).toBeInstanceOf(SponsorError);
		expect([refused.status, refused.message]).toEqual([400, 'Choose a registered member']);
		for (const [status, body] of [[503, '{}'], [403, 'x'], [200, 'x'], [200, '{"sponsors":{}}'], [200, '{"sponsors":[{"botUserId":7,"sponsorUserId":2,"sharedProjectIds":"yes"}]}']] as const)
			expect(await loadSponsors(server(status, body).place).catch((error) => error)).toBeInstanceOf(SponsorError);
		expect(await loadSponsors(server(200, JSON.stringify({ sponsors: [entry(2)] })).place)).toHaveLength(1);
	});
});

describe('who gets a control', () => {
	test('the owner for every bot here, the marked member for theirs, nobody else', () => {
		expect(sponsorRows([entry(2, ['ch_1'])], members, 'ch_1', 1, true).map((row) => [row.bot.id, row.sponsor?.name ?? null, row.shared, row.canPickSponsor, row.canShare]))
			.toEqual([[7, 'hana', true, true, false], [8, null, false, true, false]]);
		expect(sponsorRows([entry(2, ['ch_2'])], members, 'ch_1', 2, false).map((row) => [row.bot.id, row.shared, row.canPickSponsor, row.canShare])).toEqual([[7, false, false, true]]);
		expect(sponsorRows([], members, 'ch_1', 3, false)).toEqual([]);
	});
	test('nothing is offered while it is not known', () => {
		expect(sponsorRows(null, members, 'ch_1', 1, true)).toEqual([]);
		expect(sponsorRows([entry(2)], members, 'ch_1', null, true)).toEqual([]);
	});
});

describe('the screen', () => {
	const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');
	test('has one panel, for the owner by rank', () => {
		expect(read('ProjectAssistant.svelte').split('<BotSponsorPanel').length).toBe(2);
		expect(read('BotSponsorPanel.svelte')).toContain("$currentUser?.highestRole === 'owner'");
	});
	test('says what the mark is and what it does not do', () => {
		const texts = ['en', 'es', 'th'].map((locale) => JSON.parse(read(`../i18n/locales/${locale}.json`)).pai);
		const keys = Object.keys(texts[0]).filter((key) => key.startsWith('sponsor_'));
		expect(keys.length).toBeGreaterThan(20);
		for (const key of keys) expect(new Set(texts.map((text) => text[key] || '')).size).toBe(3);
		expect(texts[0].sponsor_label).toBe('Marked as paid for by');
		for (const part of ['In the Assistant, only', 'In chat rooms it answers only that member and their own AIs', 'not what it costs', 'owner sees every mark']) expect(texts[0].sponsor_scope).toContain(part);
	});
});
