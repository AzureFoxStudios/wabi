import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { ago, aiState, disconnectAi, freeName, loadAis, readAis, renameAi, type Ai } from './aiList';
import en from './i18n/locales/en.json';

// The owner's one table of AIs. It must never leave an AI out silently, and never say that one is
// connected, gone or renamed when nobody knows that.

const row = (over: Record<string, unknown> = {}) => ({
	botUserId: 7, name: 'claude', firstName: null, kind: 'server', project: null, keeper: null,
	connections: [{ id: 'a1', app: 'claude', url: 'https://wabi.example/mcp/a1', botUserId: 7, createdAt: 1 }],
	people: [{ name: 'rosa', app: 'Claude', since: 1_700_000_000 }], lastUsedAt: 1_700_000_100, rooms: 5, readOnlyRooms: 2, ...over
});
const one = (over: Record<string, unknown> = {}): Ai => readAis({ ais: [row(over)] })![0];

describe('reading the table', () => {
	test('is sorted by name and shows hidden characters in a name', () => {
		const ais = readAis({ ais: [row({ botUserId: 9, name: 'robin' }), row({ name: 'cod\u200bex' }), row({ botUserId: 8, name: 'Claude' })] })!;
		expect(ais.map((ai) => ai.shown)).toEqual(['Claude', 'cod[U+200B]ex', 'robin']);
		expect(ais[1].name).toBe('cod\u200bex');
	});

	test('one row that is not understood is a failure, never a shorter table', () => {
		for (const broken of [row({ botUserId: '7' }), row({ name: '' }), row({ kind: 'spaceship' }), null, 5]) expect(readAis({ ais: [row(), broken] })).toBeNull();
		for (const body of [null, '<!doctype html>', {}, { ais: {} }]) expect(readAis(body)).toBeNull();
		expect(readAis({ ais: [] })).toEqual([]);
	});

	test('an old server and a failure are two things, and none of them is an empty table', async () => {
		const answer = (status: number, body: unknown) => loadAis({ server: 'https://w.example', token: 't', fetch: (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch });
		expect(await answer(200, { ais: [row()] })).toMatchObject({ view: 'ready', ais: [{ id: 7 }] });
		expect(await answer(404, {})).toEqual({ view: 'old' });
		expect(await answer(404, { type: 'not_found', error: 'x' })).toEqual({ view: 'error' });
		expect(await answer(403, { type: 'forbidden' })).toEqual({ view: 'error' });
		expect(await answer(200, { nothing: true })).toEqual({ view: 'error' });
		expect(await loadAis({ server: 'https://w.example', token: 't', fetch: (async () => { throw new TypeError('down'); }) as unknown as typeof fetch })).toEqual({ view: 'error' });
	});
});

describe('how an AI stands', () => {
	test('an invite nobody used is waiting; a program with a key never is', () => {
		expect(aiState(one())).toBe('on');
		expect(aiState(one({ people: [] }))).toBe('waiting');
		expect(aiState(one({ kind: 'project', people: [] }))).toBe('waiting');
		expect(aiState(one({ kind: 'key', connections: [], people: [], lastUsedAt: null }))).toBe('on');
	});

	test('a member’s own AI: gone keeper before a pause, a pause before waiting', () => {
		const keeper = { id: 3, name: 'hana', pausedByKeeper: false, pausedByOwner: false, inGoodStanding: true };
		const theirs = (over: object, people = row().people) => aiState(one({ kind: 'member', keeper: { ...keeper, ...over }, people }));
		expect(theirs({})).toBe('on');
		expect(theirs({}, [])).toBe('waiting');
		expect(theirs({ pausedByOwner: true }, [])).toBe('paused');
		expect(theirs({ pausedByKeeper: true })).toBe('paused');
		expect(theirs({ pausedByOwner: true, inGoodStanding: false })).toBe('stopped');
	});

	test('"used" is told in the words of the app’s language, and never in the future', () => {
		const now = 1_800_000_000;
		expect(ago(now - 20, now, 'en')).toBe('this minute');
		expect(ago(now + 90, now, 'en')).toBe('this minute');
		expect(ago(now - 5 * 60, now, 'en')).toBe('5 minutes ago');
		expect(ago(now - 3 * 3600, now, 'en')).toBe('3 hours ago');
		expect(ago(now - 26 * 3600, now, 'en')).toBe('yesterday');
		expect(ago(now - 2 * 86_400, now, 'es')).toBe('anteayer');
		expect(ago(now - 40 * 86_400, now, 'en')).toMatch(/\d{4}/);
	});
});

test('a new AI is offered a name nobody has: not the first name of a renamed one, nor a person’s', () => {
	expect(freeName('claude', [])).toBe('claude');
	expect(freeName('claude', [one()])).toBe('claude-2');
	expect(freeName('claude', [one({ name: 'Scout', firstName: 'claude' })])).toBe('claude-2');
	expect(freeName('claude', [one()], ['Claude-2'])).toBe('claude-3');
	expect(freeName('other', [])).toBe('ai');
});

test('a refusal comes with the server’s reason, and an unclear answer is not called a failure', async () => {
	const sent: string[] = [];
	const place = (status: number, body: unknown) => ({ server: 'https://w.example', token: 't', fetch: (async (url: string, init: RequestInit) => { sent.push(`${url} ${init.body}`); return new Response(JSON.stringify(body), { status }); }) as unknown as typeof fetch });
	expect(await renameAi(place(200, {}), 7, 'scout')).toEqual({ outcome: 'done' });
	expect(await disconnectAi(place(200, {}), 7)).toEqual({ outcome: 'done' });
	expect(sent).toEqual(['https://w.example/api/bot/ais/name {"botUserId":7,"name":"scout"}', 'https://w.example/api/bot/ais/disconnect {"botUserId":7}']);
	expect(await renameAi(place(409, { type: 'conflict', error: 'Taken' }), 7, 'rosa')).toEqual({ outcome: 'refused', reason: 'Taken' });
	expect(await disconnectAi(place(503, { type: 'unavailable', error: 'Unreadable' }), 7)).toEqual({ outcome: 'refused', reason: 'Unreadable' });
	for (const status of [500, 502, 503]) expect(await disconnectAi(place(status, {}), 7)).toEqual({ outcome: 'unsure' });
	expect(await disconnectAi({ server: 'https://w.example', token: 't', fetch: (async () => { throw new TypeError('down'); }) as unknown as typeof fetch }, 7)).toEqual({ outcome: 'unsure' });
});

describe('where it is', () => {
	const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');

	test('the table is mounted once, at the top of the AI page', () => {
		const admin = read('components/AdminWorkspace.svelte');
		expect(admin.match(/<AiTable/g)).toHaveLength(1);
		const ai = admin.slice(admin.indexOf("{:else if section === 'ai'}"), admin.indexOf("{:else if section === 'gates'}"));
		expect(ai).toMatch(/<BotKeysAfterHandover \/>\s*<AiTable \/>/);
	});

	test('its parts keep to the theme and to the app’s own dialogs', () => {
		for (const part of ['AiTable', 'AiConnectForm', 'AiSettings']) {
			const source = read(`components/admin/${part}.svelte`);
			expect(source).not.toMatch(/window\.(confirm|alert|prompt)/);
			expect(source).not.toMatch(/#[0-9a-f]{3,6}\b|rgb\(/i);
		}
	});

	test('the English says what a disconnect keeps, and that a member’s AI cannot come back', () => {
		expect(en.ai_list.disconnect_back).toContain('What it wrote stays.');
		expect(en.ai_list.disconnect_back).toContain('same name');
		expect(en.member_ai.retire_body).toContain('This cannot be undone.');
	});
});
