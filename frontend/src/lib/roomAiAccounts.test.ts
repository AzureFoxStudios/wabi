import { beforeEach, describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { accountOf, authorAccountId, dropAiLists, loadRoomAiAccounts, noteAiAuthor, parseRoomAiAccounts, placeKey, refreshRoomAiAccounts, roomAiLists, whoseAi, type AiListDeps } from './roomAiAccounts';

const locale = (name: string) => JSON.parse(readFileSync(join(import.meta.dir, `i18n/locales/${name}.json`), 'utf8'));
const en = locale('en'), es = locale('es'), th = locale('th');
const t = (key: string, options?: { values?: Record<string, string | number> }) => {
	const text = key.split('.').reduce((at, part) => at[part], en) as unknown as string;
	return text.replace(/\{(\w+)\}/g, (_, name) => String(options?.values?.[name]));
};
const answer = (accounts: unknown[]) => ({ channelId: 'chat', state: 'ai_space', source: 'server', accounts });
const robin = { id: 7, name: 'robin', kind: 'member_ai', keeperId: 3, keeperName: 'ana', blocked: false };

describe('whose AI wrote it', () => {
	const whose = (entry: Record<string, unknown>) => whoseAi(t, parseRoomAiAccounts(answer([entry])).accounts[0]);
	test('says what the server said and nothing else', () => {
		expect(whose(robin)).toBe("ana's AI");
		expect(whose({ id: 7, name: 'robin', kind: 'member_ai' })).toBe("a member's AI");
		expect(whose({ id: 7, name: 'robin', kind: 'server_ai' })).toBe('server AI');
		expect(whose({ id: 7, name: 'robin', kind: 'unknown' })).toBeNull();
		expect(whose({ id: 7, name: 'robin', kind: 'something new' })).toBeNull();
		expect(whoseAi(t, undefined)).toBeNull();
	});
	test('who pays never shows, even in an answer that has it', () => {
		const parsed = parseRoomAiAccounts(answer([{ id: 7, name: 'robin', kind: 'server_ai', sponsorName: 'milo', keeperName: 'milo' }]));
		expect(JSON.stringify(parsed)).not.toContain('milo');
	});
	test('a refusal or an odd answer is unknown, never an empty room', () => {
		for (const odd of [null, 'x', [], { error: 'Channel access denied' }, { channelId: 'chat' }, answer([{ name: 'robin' }]), answer(['x'])]) {
			expect(parseRoomAiAccounts(odd)).toEqual({ state: 'unknown', accounts: [] });
		}
		expect(parseRoomAiAccounts(answer([])).state).toBe('ready');
	});
	test('an author is found by account number, not by a part of it', () => {
		const list = parseRoomAiAccounts(answer([robin]));
		expect([accountOf(list, 'user-7')?.name, accountOf(list, '7')?.name]).toEqual(['robin', 'robin']);
		expect([accountOf(list, 'user-77'), accountOf(list, 'guest-7'), accountOf(list, null)]).toEqual([undefined, undefined, undefined]);
		expect([authorAccountId('user-0'), authorAccountId('user-7x')]).toEqual([null, null]);
	});
});

describe('the lists', () => {
	const answers = new Map<string, unknown>();
	let asked: string[] = [];
	let later: (() => void)[] = [];
	const deps: AiListDeps = {
		token: async (server) => `token of ${server}`,
		later: (work) => { later.push(work); },
		fetch: async (url) => { asked.push(url); const found = answers.get(url); return found instanceof Response ? found.clone() : Response.json(found ?? { error: 'not_found' }, { status: found ? 200 : 404 }); }
	};
	const url = (server: string, room = 'chat') => `${server}/api/channels/${room}/ai-accounts`;
	const [one, two] = ['http://one.example', 'http://two.example'];
	const at = (server: string, account = '3', channel = 'chat') => ({ server, account, channel });
	const read = (place: Parameters<typeof placeKey>[0]) => get(roomAiLists)[placeKey(place)];
	beforeEach(() => { dropAiLists(one); dropAiLists(two); answers.clear(); asked = []; later = []; });

	test('two servers and two accounts never share one', async () => {
		answers.set(url(one), answer([robin]));
		await loadRoomAiAccounts(at(one), deps);
		expect(read(at(one))?.accounts[0].keeperName).toBe('ana');
		expect(read(at(two))).toBeUndefined();
		// The guest who signs in next sees nothing of what the member was told.
		expect(read(at(one, 'guest'))).toBeUndefined();
	});
	test('a sign-out forgets that server only, also an answer still on its way', async () => {
		for (const server of [one, two]) { answers.set(url(server), answer([robin])); await loadRoomAiAccounts(at(server), deps); }
		const late = refreshRoomAiAccounts(at(one), deps);
		dropAiLists(`${one}/`);
		await late;
		expect([read(at(one)), read(at(two))?.state]).toEqual([undefined, 'ready']);
	});
	test('an older server, a refusal and no answer are told apart', async () => {
		await loadRoomAiAccounts(at(one), deps);
		expect(read(at(one)).state).toBe('old');
		answers.set(url(one), Response.json({ error: 'Channel not found', type: 'NotFound' }, { status: 404 }));
		await loadRoomAiAccounts(at(one), deps);
		expect(read(at(one)).state).toBe('unknown');
		answers.set(url(one), answer([robin]));
		await loadRoomAiAccounts(at(one), deps);
		await loadRoomAiAccounts(at(one), { ...deps, fetch: async () => { throw new TypeError('offline'); } });
		expect(read(at(one))).toEqual({ state: 'unknown', accounts: [] });
	});
	test('a failed answer is tried again later, a few times, and not after a sign-out', async () => {
		noteAiAuthor(at(one), 'user-7', { ...deps, fetch: async () => { throw new TypeError('offline'); } });
		await Bun.sleep(1);
		expect([read(at(one)).state, later.length]).toEqual(['unknown', 1]);
		answers.set(url(one), Response.json({ error: 'x', type: 'Internal' }, { status: 500 }));
		await loadRoomAiAccounts(at(one), deps);
		for (let round = 0; round < 20; round++) { for (const work of later.splice(0)) work(); await Bun.sleep(1); }
		expect(asked.length).toBeLessThanOrEqual(6);
		await refreshRoomAiAccounts(at(one), deps);
		answers.set(url(one), answer([robin]));
		for (const work of later.splice(0)) work();
		await Bun.sleep(1);
		expect(read(at(one)).state).toBe('ready');
		answers.delete(url(one)); answers.set(url(one), new Response('x', { status: 502 }));
		await refreshRoomAiAccounts(at(one), deps);
		dropAiLists(one);
		const before = asked.length;
		for (const work of later.splice(0)) work();
		await Bun.sleep(1);
		expect([asked.length, read(at(one))]).toEqual([before, undefined]);
	});
	test('an AI that comes in while the list is on its way is not missed, and many unknown ones cost two requests', async () => {
		answers.set(url(one), answer([]));
		// It is let in just after the first answer was made.
		const loading = loadRoomAiAccounts(at(one), { ...deps, fetch: async (...call) => { const first = await deps.fetch(...call); answers.set(url(one), answer([robin])); return first; } });
		noteAiAuthor(at(one), 'user-7', deps);
		await loading; await Bun.sleep(1);
		expect(accountOf(read(at(one)), 'user-7')?.name).toBe('robin');
		asked = [];
		for (let id = 100; id < 140; id++) noteAiAuthor(at(one), `user-${id}`, deps);
		await Bun.sleep(2);
		expect(asked).toHaveLength(2);
	});
	test('an AI the list does not have is asked for once', async () => {
		answers.set(url(one), answer([robin]));
		noteAiAuthor(at(one), 'user-7', deps);
		await Bun.sleep(1);
		for (let again = 0; again < 5; again++) { noteAiAuthor(at(one), 'user-7', deps); noteAiAuthor(at(one), 'user-9', deps); await Bun.sleep(1); }
		expect(asked).toHaveLength(2);
		await refreshRoomAiAccounts(at(one), deps);
		noteAiAuthor(at(one), 'user-9', deps);
		await Bun.sleep(1);
		expect(asked).toHaveLength(4);
	});
});

test('every new text is there in three languages, and none claims too much', () => {
	for (const part of ['room_ai', 'member_ai']) {
		for (const [key, text] of Object.entries(en[part] as Record<string, string>)) {
			const values = (from: string) => [...from.matchAll(/\{(\w+)/g)].map(([, name]) => name).filter((name) => !['one', 'other'].includes(name)).sort();
			for (const other of [es, th]) {
				expect(other[part][key], `${part}.${key}`).toBeString();
				if (key !== 'bot') expect(other[part][key], `${part}.${key}`).not.toBe(text);
				expect([...new Set(values(other[part][key]))], `${part}.${key}`).toEqual([...new Set(values(text))]);
			}
			expect(text).not.toMatch(/no AI\b|AI-free/i);
			// Forum votes of AI accounts are explained at the score, not here.
			expect(text).not.toMatch(/vote/i);
		}
	}
});
