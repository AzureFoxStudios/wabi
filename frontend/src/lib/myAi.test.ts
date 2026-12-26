import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import en from './i18n/locales/en.json';
import es from './i18n/locales/es.json';
import th from './i18n/locales/th.json';
import { askMyAi, canKeepAi, computerLine, groupMyAis, likelyApp, loadMyAis, myAiState, readConnections, readMyAiLog, readMyAiRooms, readMyAis, ROOM_REASONS, suggestedAiName, WAKE_ROWS, type MyAi } from './myAi';
import { myAiProblem } from './myAiProblem';

const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');
const server = (path: string) => read(`../../../core/crates/wabi-server/src/${path}`);
const usual = { myOtherAis: true, people: false, otherMembersAis: false };
const row = (more: object = {}) => ({ requestId: 'r1', username: 'robin', note: '', status: 'approved', createdAt: 5, botUserId: 7, pausedByKeeper: false, pausedByOwner: false, switchedOff: false, lastUsedAt: null, wake: usual, ...more });
const ai = (more: object = {}) => readMyAis({ requests: [row(more)] })!.ais[0];
type Call = { url: string; init: RequestInit };
function place(status: number, body: unknown) {
	const calls: Call[] = [];
	const fetch = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }); }) as unknown as typeof globalThis.fetch;
	return { calls, at: { server: 'https://wabi.example', token: 'secret-token', fetch } };
}

describe('who sees the page', () => {
	test('a registered person; not a guest, a bot, nobody, or an account that is not known yet', () => {
		for (const highestRole of ['member', 'moderator', 'admin', 'owner']) expect(canKeepAi({ dbUserId: 3, highestRole, isRegistered: true })).toBe(true);
		for (const user of [null, undefined, {}, { dbUserId: 3 }, { highestRole: 'member' }, { dbUserId: 3, highestRole: 'guest' }, { dbUserId: 3, highestRole: 'member', isRegistered: false }, { dbUserId: 3, highestRole: 'member', isBot: true }]) expect([user, canKeepAi(user)]).toEqual([user, false]);
	});
});

describe('what the server said', () => {
	test('a line that is not understood makes the whole list unknown', () => {
		expect(readMyAis({ requests: [row()] })).toEqual({ ais: [ai()], allPaused: false, aisMayTalk: null });
		for (const odd of [{ status: 'paused' }, { requestId: 1 }, { username: null }, { botUserId: null }, { wake: undefined }, { wake: { ...usual, people: 'no' } }]) expect([odd, readMyAis({ requests: [row(), row(odd)] })]).toEqual([odd, null]);
		expect(readMyAis({})).toBeNull();
		expect(readMyAis({ requests: [], allAisPaused: true, aisMayTalk: false })).toEqual({ ais: [], allPaused: true, aisMayTalk: false });
	});

	test('older server, damaged file, guest, ended sign-in and a proxy are told apart', async () => {
		const views = [
			[404, 'not found', 'old'], [503, { error: 'x', type: 'ServiceUnavailable' }, 'unreadable'], [503, '<html>', 'error'],
			[403, { error: 'x', type: 'Forbidden' }, 'refused'], [401, { error: 'x', type: 'Unauthorized' }, 'signed_out'], [500, { error: 'x', type: 'Internal' }, 'error'], [200, 'ok', 'error'], [200, { requests: 'none' }, 'error']
		] as const;
		for (const [status, body, view] of views) expect([status, (await loadMyAis(place(status, body).at)).view]).toEqual([status, view]);
	});

	test('what only the owner can end is said before the member\'s own pause', () => {
		expect(myAiState(ai(), false)).toBe('on');
		expect(myAiState(ai({ pausedByKeeper: true }), false)).toBe('paused_by_you');
		expect(myAiState(ai({ pausedByOwner: true }), true)).toBe('paused_by_owner');
		expect(myAiState(ai({ pausedByKeeper: true, pausedByOwner: true }), false)).toBe('paused_by_both');
		expect([myAiState(ai(), true), myAiState(ai({ pausedByKeeper: true }), true)]).toEqual(['paused_all', 'paused_all_and_you']);
		expect(myAiState(ai({ pausedByOwner: true, switchedOff: true }), true)).toBe('off');
	});

	test('the reason of a refusal is read, and an older server gives none', () => {
		expect([ai().reason, ai({ reason: null }).reason, ai({ status: 'denied', reason: 'Not this month.' }).reason]).toEqual(['', '', 'Not this month.']);
		const page = read('components/settings/MyAiSettingsTab.svelte');
		expect(page).toContain("work.send('withdraw', { requestId: open.requestId })");
		expect(page).toContain('<bdi>{groups.denied.reason}</bdi>');
		expect(server('api/member_ai.rs')).toContain('.route("/withdraw", post(withdraw))');
	});

	test('a refusal stays in sight until the member asks again', () => {
		const list = (...states: string[]) => readMyAis({ requests: states.map((status, index) => row({ status, requestId: `r${index}`, botUserId: status === 'approved' || status === 'retired' ? index + 1 : null })) })!.ais as MyAi[];
		expect(groupMyAis(list('denied')).denied?.requestId).toBe('r0');
		const later = groupMyAis(list('denied', 'retired', 'approved', 'open'));
		expect([later.denied, later.open?.requestId, later.kept.length, later.over.map((entry) => entry.requestId)]).toEqual([null, 'r3', 1, ['r1', 'r0']]);
		expect(groupMyAis([]).open).toBeNull();
	});
});

describe('one request', () => {
	test('the password proof is in a header of that request and nowhere else', async () => {
		const { calls, at } = place(200, { ok: true });
		await askMyAi(at, 'pause', { botUserId: 7, paused: false }, 'proof');
		expect([calls[0].url, calls[0].init.method, (calls[0].init.headers as Record<string, string>)['X-Stepup-Token'], calls[0].init.body]).toEqual(['https://wabi.example/api/bot/member-ai/pause', 'POST', 'proof', '{"botUserId":7,"paused":false}']);
		await askMyAi(at, 'mine');
		expect([calls[1].init.method, 'X-Stepup-Token' in (calls[1].init.headers as object), 'body' in calls[1].init]).toEqual(['GET', false, false]);
	});

	test('a "no" is the server\'s own sentence; without a clear answer nothing is claimed', async () => {
		const say = (key: string, options?: { values?: Record<string, unknown> }) => `${key} ${options?.values?.reason ?? ''}`.trim();
		const refused = await askMyAi(place(403, { error: 'Join this room first', type: 'Forbidden' }).at, 'channel-access', {});
		expect(refused.kind !== 'ok' && myAiProblem(say, refused)).toBe('my_ai.refused Join this room first');
		expect((await askMyAi(place(503, { error: 'x', type: 'ServiceUnavailable' }).at, 'wake', {})).kind).toBe('refused');
		for (const [status, body] of [[502, 'bad gateway'], [500, { error: 'x', type: 'Internal' }], [200, 'half an ans']] as const) expect((await askMyAi(place(status, body).at, 'wake', {})).kind).toBe('unsure');
		expect((await askMyAi(place(401, {}).at, 'pause', {}, 'proof')).kind).toBe('password');
		expect((await askMyAi(place(401, {}).at, 'pause', {})).kind).toBe('signed_out');
		expect((await askMyAi(place(404, 'x').at, 'rooms')).kind).toBe('old');
		const lost = { server: '', token: '', fetch: (async () => { throw new Error('offline'); }) as unknown as typeof fetch };
		expect([(await askMyAi(lost, 'wake', {})).kind, (await askMyAi(lost, 'mine')).kind]).toEqual(['unsure', 'failed']);
	});
});

describe('rooms', () => {
	const room = (name: string, more: object = {}) => ({ channelId: name, name, kind: 'text', here: false, why: null, ...more });
	test('offers only what the server offers, and always the way out', () => {
		const read = readMyAiRooms({ membersMayPlace: true, rooms: [room('b'), room('a', { here: true, why: 'human_space' }), room('c', { why: 'not_joined' }), room('d', { why: 'something new' }), room('e', { kind: 'group' })] })!;
		expect(read.open.map((entry) => entry.id)).toEqual(['a', 'b']);
		expect(read.closed.map((entry) => [entry.id, entry.why])).toEqual([['c', 'not_joined'], ['d', 'other']]);
		expect(readMyAiRooms({ rooms: [] })?.mayPlace).toBe(false);
		for (const odd of [{}, { rooms: [{ channelId: 'x' }] }, { rooms: [room('x', { here: 'yes' })] }]) expect(readMyAiRooms(odd)).toBeNull();
	});

	test('every reason of the server has words', () => {
		const rust = server('api/member_ai_rooms.rs');
		for (const reason of ROOM_REASONS) {
			expect(rust).toContain(`"${reason}"`);
			expect((en.my_ai as Record<string, string>)[`why_${reason}`]).toBeTruthy();
		}
	});
});

test('an app counts as connected only when somebody signed in with it', () => {
	const connections = readConnections({ connections: [{ id: 'a', app: 'codex', url: 'https://wabi.example/mcp/a', signedIn: [{ app: 'x', since: 9 }] }, { id: 'b', app: 'other', url: 'https://wabi.example/mcp/b' }] })!;
	expect(connections.map((entry) => entry.signedIn.length)).toEqual([1, 0]);
	expect(readConnections({ connections: [{ id: 'a' }] })).toBeNull();
});

test('the log is newest first, names no closed room, and says who did what matters', () => {
	const { lines, wakeSetByOwner } = readMyAiLog({ wakeSetByOwner: true, entries: [
		{ event: 'member_ai_paused', atMicros: 1, actorUserId: 9 }, { event: 'post', atMicros: 2, channelId: 'c', actorUserId: 9 },
		{ event: 'post', atMicros: 3, privateChat: true }, { event: 'forum_post_created', atMicros: 4, channelId: 'c' }, { event: 'brand_new', atMicros: 5 }
	] })!;
	expect(lines.map((line) => line.key)).toEqual(['other', 'forum', 'post', 'post', 'paused']);
	expect([lines[0].other, lines[2].place, lines[3].by, lines[4].by, wakeSetByOwner]).toEqual(['brand_new', 'private_chat', null, 9, true]);
	for (const line of lines) expect((en.my_ai as Record<string, string>)[`did_${line.key}`]).toBeTruthy();
	expect(readMyAiLog({})).toBeNull();
});

describe('the page', () => {
	const tab = read('components/settings/MyAiSettingsTab.svelte'), card = read('components/settings/MyAiCard.svelte');

	test('says what it costs, who can read it, whose name it carries and what no switch opens', () => {
		for (const key of ['know_cost', 'know_read', 'know_name', 'know_reach']) expect(tab).toContain(`'${key}'`);
		expect(en.my_ai.know_cost).toContain('You pay for it');
		expect(en.my_ai.know_read).toContain('The server and its owner can read');
		expect(en.my_ai.know_name).toContain('It carries your name');
		expect(WAKE_ROWS).toEqual(['myOtherAis', 'people', 'otherMembersAis']);
		expect(card).toContain("$_('my_ai.wake_guests')");
	});

	test('keeps nothing in the browser and shows no key', () => {
		for (const source of [tab, card, read('myAi.ts'), read('components/settings/MyAiLog.svelte')]) {
			expect(source).not.toMatch(/localStorage|sessionStorage|console\.|document\.cookie/);
			expect(source).not.toMatch(/history\.|location\.(assign|replace|href\s*=)/);
		}
	});

	test('is in Settings for those who can have an AI, and works for the active server', () => {
		const settings = read('components/Settings.svelte');
		expect(settings).toContain('$: canKeepAi = mayKeepAi($currentUser);');
		expect(settings).toMatch(/!canKeepAi && activeSettingsTab === 'my_ai'/);
		expect(tab).toContain('const server = $activeServerUrl');
	});

	test('nothing says any more that the page is missing', () => {
		for (const locale of [en, es, th]) expect('not_yet' in locale.member_ai).toBe(false);
	});

	test('three languages have the same words to fill in', () => {
		const names = (value: string) => [...value.matchAll(/\{(\w+)[,}]/g)].map((match) => match[1]).sort();
		for (const locale of [es, th] as unknown as { my_ai: Record<string, string> }[]) {
			expect(Object.keys(locale.my_ai)).toEqual(Object.keys(en.my_ai));
			for (const [key, value] of Object.entries(en.my_ai)) expect([key, names(locale.my_ai[key])]).toEqual([key, names(value)]);
		}
	});
});

describe('an AI of one\'s own, and the computer', () => {
	test('the name says whose AI it is, fits, and is not one the member has', () => {
		expect(suggestedAiName('Joey', 'claude')).toBe('joey-claude');
		expect(suggestedAiName('@Joey  Smith', 'chatgpt')).toBe('joey-smith-chatgpt');
		expect(suggestedAiName('joey', 'other', ['Joey-AI', 'joey-ai-2'])).toBe('joey-ai-3');
		expect(suggestedAiName('', 'codex')).toBe('my-codex');
		expect([...suggestedAiName('\u{1F33F}'.repeat(40), 'chatgpt', [])].length).toBeLessThanOrEqual(32);
		expect([likelyApp('joey-ChatGPT'), likelyApp('joey-codex'), likelyApp('robin')]).toEqual(['chatgpt', 'codex', 'claude']);
	});
	test('the computer is never shown as an AI, and does not hide an answer of the owner', () => {
		const all = [ai({ requestId: 'a', status: 'denied', botUserId: null }), ai({ requestId: 'computer:1', botUserId: 9, computer: true })];
		const found = groupMyAis(all);
		expect([found.kept, found.computer?.botUserId, found.denied?.requestId]).toEqual([[], 9, 'a']);
		expect(groupMyAis([ai({ requestId: 'computer:1', status: 'retired', computer: true })]).computer).toBeNull();
	});
	test('its line holds nothing that a shell would replace, and names files that Wabi serves', () => {
		const line = computerLine('https://wabi.example/mcp/aB_-9');
		expect(line).toEndWith(' https://wabi.example/mcp/aB_-9');
		expect(line).not.toMatch(/[$`!%\\]/);
		expect(line.match(/"/g)).toHaveLength(2);
		expect(line).toContain('https://wabi.example/computer/connect.mjs');
		for (const [, name] of read('../../static/computer/connect.mjs').match(/FILES = \[(.*)\]/)![1].matchAll(/'([^']+)'/g)) expect(read(`../../static/computer/${name}`)).toContain('export');
	});
});
