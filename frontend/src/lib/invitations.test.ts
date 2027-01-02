import { describe, expect, test } from 'bun:test';
import { parseInvitation } from './hostInvites';
import { asked, canCreateInvites, canShareServerAddress, changed, invitationProblem, KNOWN_HERE, listInvitations, makeOne, newNumber, readInvitation, sorted, titleOf } from './invitations';
import { askAboutInvitation } from './invitationStanding';
import { freshOne, ownPlaceWay, rememberWay, serverWay, wayOf } from './invitationWay';
import { letter } from './hosting/letter';
import type { HostStatus } from './hosting/status';
import en from './i18n/locales/en.json';

const TOKEN = 'ab'.repeat(32);
const KEY = 'cd'.repeat(32);
const DOOR = { address: 'tcFixture', port: 3003, key: KEY };
const row = { id: 'one', state: 'waiting', expiresAt: 1_800_000_000, forever: false, uses: 25, noLimit: false, used: 3, roleId: null, roleGone: false, fromAfar: false, copy: 'ready' };
const host = { serverId: 'place', sharing: 'lan' } as HostStatus;
function memory() {
	const kept = new Map<string, string>();
	return { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) };
}

describe('the list of invitations', () => {
	test('only the owner is offered one, as the server allows', () => {
		expect(canCreateInvites('owner')).toBe(true);
		for (const role of ['admin', 'mod', 'member', 'guest', null]) expect(canCreateInvites(role)).toBe(false);
	});

	test('an address other people cannot use is caught before an invitation is spent on it', () => {
		for (const address of ['http://localhost:3001', 'http://127.0.0.1:3001', 'http://wabi.example']) { expect(canShareServerAddress(address)).toBe(false); expect(serverWay(address).works).toBe(false); }
		for (const address of ['https://wabi.example', 'http://192.168.1.20:3001']) { expect(canShareServerAddress(address)).toBe(true); expect(serverWay(address).works).toBe(true); }
	});

	test('what the form picks is what the server is asked for', async () => {
		expect(asked({ whom: ' Mia ', people: '1', time: '168' })).toEqual({ expiresInHours: 168, uses: 1, for: 'Mia' });
		expect(asked({ whom: '', people: 'all', time: 'forever', roleId: 'community-a' })).toEqual({ forever: true, noLimit: true, roleId: 'community-a' });
		const calls: Array<{ url: string; init: RequestInit }> = [];
		const made = await makeOne('https://wabi.example/', { whom: '', people: '5', time: '24' }, async (url, init) => { calls.push({ url, init }); return Response.json({ id: 'one', token: TOKEN, expiresAt: 1_800_000_000, uses: 5 }); });
		expect([calls[0].url, calls[0].init.method, JSON.parse(String(calls[0].init.body))]).toEqual(['https://wabi.example/api/invites', 'POST', { expiresInHours: 24, uses: 5 }]);
		expect(parseInvitation(serverWay('https://wabi.example').write(made, { until: null, places: 5 })!.link)).toEqual({ server: 'https://wabi.example', token: TOKEN });
	});

	test('the page gives each wish a number, and an older server gets the wish without it', async () => {
		const once = newNumber();
		expect(once).toMatch(/^[0-9a-f]{32}$/);
		expect(newNumber()).not.toBe(once);
		const wish = { whom: '', people: '30', time: '72', once } as const;
		const bodies: unknown[] = [];
		const answers = (...statuses: number[]) => async (_url: string, init: RequestInit) => {
			bodies.push(JSON.parse(String(init.body)));
			return Response.json(statuses.length > 1 ? { error: 'unknown field' } : { id: 'one', token: TOKEN, expiresAt: 1, uses: 30 }, { status: statuses.shift() });
		};
		await makeOne('https://wabi.example', wish, answers(422, 200));
		expect(bodies).toEqual([{ expiresInHours: 72, uses: 30, once }, { expiresInHours: 72, uses: 30 }]);
		// Any other trouble goes to whoever asked: they ask again with the same number.
		bodies.length = 0;
		await expect(makeOne('https://wabi.example', wish, answers(500, 200))).rejects.toThrow();
		expect(bodies).toHaveLength(1);
	});

	test('what runs out goes by the server’s clock, not by this device’s', async () => {
		const now = 1_500_000_000;
		const { invitations, ahead } = await listInvitations('https://wabi.example', async () => Response.json({ now, invites: [{ ...row, state: undefined, expiresAt: now + 60 }, { ...row, state: undefined, expiresAt: now - 60 }] }));
		expect(invitations.map(({ state, left }) => [state, left])).toEqual([['waiting', 60_000], ['ran_out', -60_000]]);
		expect(Math.abs(ahead - (now * 1000 - Date.now()))).toBeLessThan(5000);
	});

	test('a change names only what is different', () => {
		expect(changed({ time: '', people: '' })).toEqual({});
		expect(changed({ whom: '', time: 'forever', people: '5' })).toEqual({ for: '', forever: true, places: 5 });
		expect(changed({ time: '720', people: 'all', noRole: true })).toEqual({ expiresInHours: 720, noLimit: true, noRole: true });
	});

	test('no limit and for ever are no large numbers on the screen, and what is not known stays so', () => {
		expect(readInvitation({ ...row, uses: 4_294_967_295, noLimit: true, expiresAt: 253_402_300_799, forever: true })).toMatchObject({ places: null, until: null, madeAt: null, opened: null, joined: null, whom: '' });
		expect(readInvitation({ ...row, for: 'Mia', madeAt: 1, opened: 2, lastOpenedAt: 3, joined: [{ userId: 7, at: 4, name: null }] })).toMatchObject({ places: 25, until: 1_800_000_000_000, whom: 'Mia', madeAt: 1000, opened: 2, lastOpenedAt: 3000, joined: [{ userId: 7, at: 4000, name: null }] });
		expect([{ used: 2 }, { used: 3, joined: [{ userId: 7, at: 4, name: 'Mia' }] }, { used: 1, joined: [{ userId: 7, at: 4, name: null }] }].map((one) => readInvitation({ ...row, ...one }).nameless)).toEqual([2, 2, 0]);
	});

	test('an older server sends no state, and the list still says where each link stands', () => {
		const older = { ...row, state: undefined, copy: undefined, expiresAt: Math.floor(Date.now() / 1000) + 3600, consumed: false, revoked: false };
		expect([older, { ...older, consumed: true }, { ...older, expiresAt: 1 }, { ...older, consumed: true, revoked: true }].map((one) => readInvitation(one).state)).toEqual(['waiting', 'used', 'ran_out', 'taken_back']);
	});

	test('the living ones and the ended ones, the newest first', async () => {
		const { invitations } = await listInvitations('https://wabi.example', async () => Response.json({ invites: [{ ...row, id: 'older' }, { ...row, id: 'new', madeAt: 9 }, { ...row, id: 'before', madeAt: 5 }, { ...row, id: 'out', state: 'ran_out' }, { ...row, id: 'back', state: 'taken_back', madeAt: 2 }] }));
		const { living, ended } = sorted(invitations);
		expect([living.map(({ id }) => id), ended.map(({ id }) => id)]).toEqual([['new', 'before', 'older'], ['back', 'out']]);
	});

	test('it is called by who it is for, or by its day', () => {
		const t = (key: string, options?: { values?: Record<string, string | number> }) => `${key} ${options?.values?.day ?? ''}`.trim();
		expect(titleOf({ whom: 'Mia', madeAt: 1 }, t, () => '2 January')).toBe('Mia');
		expect(titleOf({ whom: '', madeAt: 1 }, t, () => '2 January')).toBe('invitations.link_of 2 January');
		expect(titleOf({ whom: '', madeAt: null }, t, () => '')).toBe('invitations.older_link');
	});

	test('every answer it knows is one the server gives, and none of them stands on the page as it is', async () => {
		const files = ['../../../core/crates/wabi-server/src/api/invites.rs', '../../../src-tauri/src/hosting/mod.rs', './hostInvites.ts', './invitationAsk.ts'];
		const said = (await Promise.all(files.map((path) => Bun.file(new URL(path, import.meta.url)).text()))).join('\n');
		for (const [part, key] of KNOWN_HERE) { expect(said.includes(part), part).toBe(true); expect(invitationProblem(new Error(part))).toBe(key); }
		expect(invitationProblem(new Error('Cannot commit invitation state: disk full'))).toBe('invitations.problem_failed');
	});
});

describe('the place on this computer', () => {
	const way = (store: ReturnType<typeof memory>, address: string) => ownPlaceWay({
		command: (async () => ({ id: 'one', token: TOKEN, expiresAt: 1, uses: 1, door: DOOR })) as never, host, token: () => 'owner', store, address, letter: (code) => `Come! ${code}`
	});

	test('the message for other houses can be written again, and its key goes with the invitation', async () => {
		const store = memory(), terms = { until: null, places: 1 };
		const made = await way(store, '').make({ whom: 'Mia', people: '1', time: '168' });
		const again = way(store, '').write({ id: 'one', token: TOKEN } as never, terms)!;
		expect(again).toEqual(way(store, '').write(made, terms)!);
		expect(again.link).toBe('');
		expect(parseInvitation(again.message.replace('Come! ', '')).door).toEqual(DOOR);
		// On another computer only the Wi-Fi's link can be made.
		expect(way(memory(), '').write({ id: 'one', token: TOKEN } as never, terms)).toBeNull();
		expect(way(memory(), 'http://192.168.1.2:43129').write({ id: 'one', token: TOKEN } as never, terms)).toEqual({ link: `http://192.168.1.2:43129/join#invite=${TOKEN}`, message: '' });
		way(store, '').keep!([readInvitation({ ...row, state: 'ran_out' })]);
		expect(wayOf(store, host, 'one')?.door).toEqual(DOOR);
		way(store, '').keep!([readInvitation({ ...row, state: 'taken_back' })]);
		expect(wayOf(store, host, 'one')).toBeUndefined();
	});

	test('an invitation nobody was given is shown again, any other is not', () => {
		const store = memory(), one = readInvitation({ ...row, uses: 1, used: 0, forever: true, opened: 0 });
		rememberWay(store, host, 'one', { door: DOOR, fresh: true });
		expect(freshOne(store, host, [one])?.id).toBe('one');
		for (const other of [{ opened: 1 }, { used: 1 }, { state: 'taken_back' as const }, { left: 1000 }]) expect(freshOne(store, host, [{ ...one, ...other }])).toBeUndefined();
		rememberWay(store, host, 'one', { door: DOOR });
		expect(freshOne(store, host, [one])).toBeUndefined();
	});

	test('the message says for how many and how long', () => {
		const said: Record<string, unknown>[] = [];
		const t = (key: string, options?: { values?: Record<string, string | number> }) => { said.push({ key, ...options?.values }); return key; };
		letter(t, 'en', 'Synthetic', 'wabi://join', { until: null, places: null });
		letter(t, 'en', 'Synthetic', 'wabi://join', { until: 1_800_000_000_000, places: 5 });
		const terms = said.filter(({ key }) => key === 'host_page.message_terms');
		expect(terms).toMatchObject([{ who: 'all', ends: 'never', time: '' }, { who: 'many', count: 5, ends: 'then' }]);
		expect(en.host_page.message).toContain('{terms}');
	});
});

describe('what a friend is told before typing anything', () => {
	const answer = (body: unknown, status = 200) => askAboutInvitation('https://wabi.example', TOKEN, (async (url, init) => {
		expect([url, JSON.parse(String(init?.body))]).toEqual(['https://wabi.example/api/invites/look', { token: TOKEN }]);
		return Response.json(body, { status });
	}) as typeof fetch);
	test('the state, and the day it ran out', async () => {
		expect(await answer({ state: 'ran_out', ranOutAt: 1_800_000_000 })).toEqual({ state: 'ran_out', ranOutAt: 1_800_000_000_000 });
		expect(await answer({ state: 'taken_back' })).toEqual({ state: 'taken_back', ranOutAt: undefined });
	});
	test('no clear answer stops nobody', async () => {
		for (const [body, status] of [[{ error: 'Too many' }, 429], [{ error: 'Not found' }, 404], [{ state: 'something new' }, 200]] as const) expect(await answer(body, status)).toBeNull();
		expect(await askAboutInvitation('https://wabi.example', TOKEN, (async () => { throw new Error('no signal'); }) as unknown as typeof fetch)).toBeNull();
	});
});
