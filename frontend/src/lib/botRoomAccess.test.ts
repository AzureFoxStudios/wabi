import { describe, expect, test } from 'bun:test';
import en from './i18n/locales/en.json';
import es from './i18n/locales/es.json';
import th from './i18n/locales/th.json';
import {
	BOT_ROOM_REASONS,
	NOT_SENT_REASONS,
	botAccounts,
	botRoomGroups,
	botRoomLabel,
	botRoomList,
	chooseRoom,
	loadBotRooms,
	plannedChanges,
	readBotRoomAccess,
	saveBotRooms,
	type BotRoomDeps
} from './botRoomAccess';

// The owner ticks which rooms a bot may use. The panel may only ever show what the server says
// is saved, one typed password covers one save, and nothing goes to a server or account that is
// no longer the selected one.

const origin = 'https://wabi.example';
const BOT = 7;

type Fault = { status?: number; error?: string; throws?: boolean; appliesAnyway?: boolean; ignored?: boolean };

/** A small stand-in for the server: it holds the bot's rooms and answers like api/bots.rs. */
function rig(options: {
	granted?: string[];
	unprompted?: string[];
	refreshed?: boolean;
	stepup?: { status?: number; throws?: boolean };
	faults?: Record<string, Fault[]>;
	reads?: Fault[];
} = {}) {
	const granted = new Set(options.granted ?? []);
	const faults: Record<string, Fault[]> = structuredClone(options.faults ?? {});
	const reads = [...(options.reads ?? [])];
	const sent: string[] = [];
	const proofs: Record<string, string | undefined> = {};
	const bearers: (string | undefined)[] = [];
	const waits: number[] = [];
	const world = { token: 'access-1' as string | null, current: true, now: 1_000_000, onSend: (_step: string) => {} };
	const passwords: string[] = [];
	const deps: BotRoomDeps = {
		refresh: async () => options.refreshed !== false,
		token: () => world.token,
		stepup: async (_origin, _bearer, password) => {
			sent.push('stepup');
			passwords.push(password);
			world.onSend('stepup');
			if (options.stepup?.throws) throw new TypeError('Failed to fetch');
			if (options.stepup?.status) throw Object.assign(new Error('invalid password'), { status: options.stepup.status, stage: 'stepup' });
			return 'proof-1';
		},
		fetch: async (url, init) => {
			expect(url.startsWith(`${origin}/api/bot/channel-access`)).toBe(true);
			const headers = init.headers as Record<string, string>;
			bearers.push(headers.Authorization);
			if (init.method === 'GET') {
				sent.push('read');
				world.onSend('read');
				expect(url.endsWith(`?botUserId=${BOT}`)).toBe(true);
				const fault = reads.shift();
				if (fault?.throws) throw new TypeError('Failed to fetch');
				if (fault?.status) return new Response(JSON.stringify({ error: fault.error ?? 'no' }), { status: fault.status });
				return Response.json({
					botUserId: BOT,
					channels: [...granted].map((channelId) => ({ channelId, name: channelId, kind: 'Text', unprompted: (options.unprompted ?? []).includes(channelId) })),
					privateChatCount: 2
				});
			}
			const body = JSON.parse(String(init.body)) as { botUserId: number; channelId: string; allow: boolean };
			expect(body.botUserId).toBe(BOT);
			const step = `${body.allow ? '+' : '-'}${body.channelId}`;
			sent.push(step);
			proofs[step] = headers['X-Stepup-Token'];
			world.onSend(step);
			const fault = faults[body.channelId]?.shift();
			const apply = () => { if (body.allow) granted.add(body.channelId); else granted.delete(body.channelId); };
			if (fault?.appliesAnyway) apply();
			if (fault?.throws) throw new TypeError('Failed to fetch');
			if (fault?.status) return new Response(JSON.stringify({ error: fault.error ?? 'no' }), { status: fault.status });
			if (!fault?.ignored) apply();
			return Response.json({ botUserId: BOT, channelId: body.channelId, allowed: body.allow });
		},
		wait: async (ms) => { waits.push(ms); world.now += ms; },
		now: () => world.now
	};
	const save = (add: string[], remove: string[], password = 'hunter2') =>
		saveBotRooms({ origin, botUserId: BOT, add, remove, password, isCurrent: () => world.current }, deps);
	return { deps, granted, sent, proofs, bearers, waits, world, passwords, save };
}

const savedIds = (result: Awaited<ReturnType<typeof saveBotRooms>>) =>
	result.kind === 'done' ? [...result.access.rooms.keys()].sort() : result.kind;

describe('saving a bot’s rooms', () => {
	test('one password covers every room added; removals go first and carry no proof', async () => {
		const r = rig({ granted: ['old'] });
		const result = await r.save(['a', 'b'], ['old']);
		expect(r.sent).toEqual(['stepup', '-old', '+a', '+b', 'read']);
		expect(r.passwords).toEqual(['hunter2']);
		expect(r.proofs).toEqual({ '-old': undefined, '+a': 'proof-1', '+b': 'proof-1' });
		expect(savedIds(result)).toEqual(['a', 'b']);
		expect(result).toMatchObject({ kind: 'done', failed: [] });
	});

	test('removing rooms asks for no password at all', async () => {
		const r = rig({ granted: ['a', 'b'] });
		const result = await r.save([], ['a'], '');
		expect(r.sent).toEqual(['-a', 'read']);
		expect(savedIds(result)).toEqual(['b']);
	});

	test('a wrong password changes nothing, the removals included', async () => {
		const r = rig({ granted: ['old'], stepup: { status: 401 } });
		expect(await r.save(['a'], ['old'])).toEqual({ kind: 'notSent', reason: 'password' });
		expect(r.sent).toEqual(['stepup']);
		expect([...r.granted]).toEqual(['old']);
	});

	test('a refused step-up after a failed renewal is the sign-in, not the password', async () => {
		const r = rig({ refreshed: false, stepup: { status: 401 } });
		expect(await r.save(['a'], [])).toEqual({ kind: 'notSent', reason: 'signIn' });
	});

	test('no answer to the password check changes nothing and does not blame the password', async () => {
		expect(await rig({ stepup: { throws: true } }).save(['a'], [])).toEqual({ kind: 'notSent', reason: 'network' });
		expect(await rig({ stepup: { status: 429 } }).save(['a'], [])).toEqual({ kind: 'notSent', reason: 'busy' });
		expect(await rig({ stepup: { status: 500 } }).save(['a'], [])).toEqual({ kind: 'notSent', reason: 'refused' });
	});

	test('one refused room does not stop the others, and only that room is reported', async () => {
		const r = rig({ faults: { b: [{ status: 500 }], gone: [{ status: 404 }] } });
		const result = await r.save(['a', 'b', 'gone', 'c'], []);
		expect(savedIds(result)).toEqual(['a', 'c']);
		expect(result).toMatchObject({ kind: 'done', failed: [{ id: 'b', wanted: true, reason: 'refused' }, { id: 'gone', wanted: true, reason: 'missing' }] });
	});

	test('a failed removal is reported as a room the bot still has', async () => {
		const r = rig({ granted: ['old'], faults: { old: [{ status: 500 }] } });
		const result = await r.save(['a'], ['old']);
		expect(savedIds(result)).toEqual(['a', 'old']);
		expect(result).toMatchObject({ failed: [{ id: 'old', wanted: false, reason: 'refused' }] });
	});

	test('what the server shows afterwards decides, not the answer to the request', async () => {
		// The answer was lost but the change was made: not a failure.
		const lost = rig({ faults: { a: [{ throws: true, appliesAnyway: true }] } });
		expect(await lost.save(['a'], [])).toMatchObject({ kind: 'done', failed: [] });
		// The answer said yes but the change is not there: a failure.
		const hollow = rig({ faults: { a: [{ ignored: true }] } });
		expect(await hollow.save(['a', 'b'], [])).toMatchObject({ kind: 'done', failed: [{ id: 'a', wanted: true, reason: 'refused' }] });
		// Also after another room failed: this one was tried, so it is not called "not tried".
		const both = rig({ faults: { a: [{ throws: true }], b: [{ ignored: true }] } });
		expect(await both.save(['a', 'b'], [])).toMatchObject({ failed: [{ id: 'a', reason: 'network' }, { id: 'b', reason: 'refused' }] });
	});

	test('a lost sign-in or lost ownership stops at once; the rest is named as not tried', async () => {
		const signedOut = rig({ faults: { b: [{ status: 401 }] } });
		const result = await signedOut.save(['a', 'b', 'c'], []);
		expect(signedOut.sent).toEqual(['stepup', '+a', '+b', 'read']);
		expect(result).toMatchObject({ failed: [{ id: 'b', reason: 'signIn' }, { id: 'c', reason: 'notTried' }] });
		const demoted = rig({ granted: ['old'], faults: { old: [{ status: 403 }] } });
		expect(await demoted.save(['a'], ['old'])).toMatchObject({ failed: [{ id: 'old', wanted: false, reason: 'owner' }, { id: 'a', wanted: true, reason: 'notTried' }] });
	});

	test('a password proof that ran out mid-save is named as that, not as a lost sign-in', async () => {
		const r = rig({ faults: { b: [{ status: 401 }] } });
		r.world.onSend = (step) => { if (step === '+b') r.world.now += 121_000; };
		expect(await r.save(['a', 'b', 'c'], [])).toMatchObject({ failed: [{ id: 'b', reason: 'passwordExpired' }, { id: 'c', reason: 'notTried' }] });
	});

	test('one lost request goes on to the next room; two in a row stop', async () => {
		const once = rig({ faults: { a: [{ throws: true }] } });
		expect(await once.save(['a', 'b'], [])).toMatchObject({ failed: [{ id: 'a', reason: 'network' }] });
		const down = rig({ faults: { a: [{ throws: true }], b: [{ throws: true }] } });
		expect(await down.save(['a', 'b', 'c'], [])).toMatchObject({ failed: [{ id: 'a', reason: 'network' }, { id: 'b', reason: 'network' }, { id: 'c', reason: 'notTried' }] });
		expect(down.sent).not.toContain('+c');
	});

	test('the server’s request limit is waited out, so a long list still saves', async () => {
		// The server takes about 20 requests at once, then 10 a second.
		const r = rig({ faults: { b: [{ status: 429 }, { status: 429 }] }, reads: [{ status: 429 }] });
		expect(await r.save(['a', 'b', 'c'], [])).toMatchObject({ kind: 'done', failed: [] });
		expect(r.waits.length).toBe(3);
		expect(r.waits.every((ms) => ms >= 500)).toBe(true);
	});

	test('a limit that never lifts is given up on', async () => {
		const r = rig({ faults: { a: Array.from({ length: 50 }, () => ({ status: 429 })) } });
		expect(await r.save(['a', 'b'], [])).toMatchObject({ failed: [{ id: 'a', reason: 'busy' }] });
	});

	test('when the saved rooms cannot be read back, no state is claimed', async () => {
		const r = rig({ reads: [{ throws: true }] });
		expect(await r.save(['a'], [])).toEqual({ kind: 'unread', reason: 'network' });
	});

	test('a renewed sign-in token is used for the rest of the save', async () => {
		const r = rig();
		r.world.onSend = (step) => { if (step === '+a') r.world.token = 'access-2'; };
		await r.save(['a', 'b'], []);
		expect(r.bearers).toEqual(['Bearer access-1', 'Bearer access-2', 'Bearer access-2']);
	});

	test('after a switch of server or account nothing more is sent, the password included', async () => {
		const before = rig();
		before.world.current = false;
		expect(await before.save(['a'], ['old'])).toEqual({ kind: 'stopped' });
		expect(before.sent).toEqual([]);

		const during = rig({ granted: ['old'] });
		during.world.onSend = (step) => { if (step === '-old') during.world.current = false; };
		expect(await during.save(['a', 'b'], ['old'])).toEqual({ kind: 'stopped' });
		expect(during.sent).toEqual(['stepup', '-old']);

		const proven = rig({ granted: ['old'] });
		proven.world.onSend = (step) => { if (step === 'stepup') proven.world.current = false; };
		expect(await proven.save(['a'], ['old'])).toEqual({ kind: 'stopped' });
		expect(proven.sent).toEqual(['stepup']);
	});

	test('signed out: nothing is sent and nothing is claimed', async () => {
		const r = rig();
		r.world.token = null;
		expect(await r.save(['a'], [])).toEqual({ kind: 'notSent', reason: 'signIn' });
		expect(await r.save([], ['a'])).toEqual({ kind: 'notSent', reason: 'signIn' });
		expect(r.sent).toEqual([]);
	});
});

describe('loading a bot’s rooms', () => {
	const load = (r: ReturnType<typeof rig>) => loadBotRooms({ origin, botUserId: BOT, isCurrent: () => r.world.current }, r.deps);

	test('gives the saved rooms, the unprompted ones and the private chat count', async () => {
		const result = await load(rig({ granted: ['a', 'b'], unprompted: ['b'] }));
		if (result.kind !== 'loaded') throw new Error(result.kind);
		expect(result.access.privateChatCount).toBe(2);
		expect([...result.access.rooms.values()].map((room) => [room.id, room.unprompted])).toEqual([['a', false], ['b', true]]);
	});

	test('names each failure, and drops an answer for a server that is no longer selected', async () => {
		expect(await load(rig({ reads: [{ status: 403 }] }))).toEqual({ kind: 'failed', reason: 'owner' });
		expect(await load(rig({ reads: [{ status: 401 }] }))).toEqual({ kind: 'failed', reason: 'signIn' });
		expect(await load(rig({ reads: [{ status: 404 }] }))).toEqual({ kind: 'failed', reason: 'missing' });
		expect(await load(rig({ reads: [{ throws: true }] }))).toEqual({ kind: 'failed', reason: 'network' });
		const switched = rig({ granted: ['a'] });
		switched.world.onSend = () => { switched.world.current = false; };
		expect(await load(switched)).toEqual({ kind: 'stopped' });
	});

	test('an answer that is not a room list is a failure, never an empty list', () => {
		expect(readBotRoomAccess('<!doctype html>', BOT)).toBeNull();
		expect(readBotRoomAccess({ botUserId: BOT }, BOT)).toBeNull();
		expect(readBotRoomAccess({ botUserId: 8, channels: [], privateChatCount: 0 }, BOT)).toBeNull();
		expect(readBotRoomAccess({ botUserId: BOT, channels: [{ name: 'x' }], privateChatCount: 0 }, BOT)).toBeNull();
		expect(readBotRoomAccess({ botUserId: BOT, channels: [], privateChatCount: 0 }, BOT)).toEqual({ rooms: new Map(), privateChatCount: 0 });
	});
});

describe('the room list', () => {
	const access = readBotRoomAccess({
		botUserId: BOT,
		channels: [
			{ channelId: 'ch_plan', name: 'plan', kind: 'Planning', unprompted: false },
			{ channelId: 'ch_desk', name: 'desk', kind: 'Reception', unprompted: false },
			{ channelId: 'ch_hidden', name: 'hidden', kind: 'Forum', unprompted: true },
			{ channelId: 'ch_dm', name: 'leak', kind: 'Dm', unprompted: false }
		],
		privateChatCount: 3
	}, BOT)!;
	const channels = [
		{ id: 'ch_talk', name: 'talk', type: 'text' },
		{ id: 'ch_plan', name: 'plan renamed', type: 'planning' },
		{ id: 'ch_code', name: 'code', type: 'lore' },
		{ id: 'dm-1-2', name: 'rosa', type: 'dm' },
		{ id: 'group-9', name: 'book club', type: 'group' },
		{ id: 'dm-3-4', name: 'odd', type: 'text' },
		{ id: 'ch_folder', name: 'Folder', type: 'category' },
		{ id: 'ch_desk', name: 'desk', type: 'reception' },
		{ id: 'ch_other_desk', name: 'other desk', type: 'reception' }
	];
	const rooms = botRoomList(channels, access);

	test('never lists a DM, a group or a folder', () => {
		expect(rooms.map((room) => room.id)).not.toContain('dm-1-2');
		expect(rooms.map((room) => room.id)).not.toContain('dm-3-4');
		expect(rooms.map((room) => room.id)).not.toContain('group-9');
		expect(rooms.map((room) => room.id)).not.toContain('ch_folder');
		expect(rooms.map((room) => room.id)).not.toContain('ch_dm');
	});

	test('every room the bot really has is listed, also one the app would not offer or does not know', () => {
		const have = rooms.filter((room) => room.granted).map((room) => room.id).sort();
		expect(have).toEqual(['ch_desk', 'ch_hidden', 'ch_plan']);
		expect(rooms.find((room) => room.id === 'ch_hidden')).toMatchObject({ name: 'hidden', type: 'forum', unprompted: true });
		expect(rooms.find((room) => room.id === 'ch_plan')!.name).toBe('plan renamed');
		expect(rooms.map((room) => room.id)).not.toContain('ch_other_desk');
	});

	test('is grouped by kind with projects first, and search narrows it by name', () => {
		expect(botRoomGroups(rooms, '').map((group) => [group.labelKey, group.rooms.map((room) => room.name)])).toEqual([
			['bot_rooms.kind_projects', ['code', 'plan renamed']],
			['channel_type.text', ['talk']],
			['channel_type.forum', ['hidden']],
			['channel_type.reception', ['desk']]
		]);
		expect(botRoomGroups(rooms, ' #TALK ').flatMap((group) => group.rooms.map((room) => room.id))).toEqual(['ch_talk']);
		expect(botRoomGroups(rooms, 'nothing like this')).toEqual([]);
	});

	test('choices are kept only where they differ from what is saved', () => {
		const talk = rooms.find((room) => room.id === 'ch_talk')!, plan = rooms.find((room) => room.id === 'ch_plan')!;
		let choices = chooseRoom({}, talk, true);
		choices = chooseRoom(choices, plan, false);
		expect(plannedChanges(rooms, choices)).toMatchObject({ add: [{ id: 'ch_talk' }], remove: [{ id: 'ch_plan' }] });
		choices = chooseRoom(chooseRoom(choices, talk, false), plan, true);
		expect(choices).toEqual({});
		// A room that was deleted while the panel was open is not sent.
		expect(plannedChanges(rooms, { ch_deleted: true })).toEqual({ add: [], remove: [] });
	});
});

describe('the bot list', () => {
	test('takes bot accounts from the member lists, plus one made in this visit, each once', () => {
		const members = [
			{ id: 'user-1', username: 'rosa', dbUserId: 1, isBot: false },
			{ id: 'user-9', username: 'zeta', dbUserId: 9, isBot: true },
			{ id: 'user-7', username: 'codex', dbUserId: 7, isBot: true },
			{ id: 'x', username: 'ghost', isBot: true }
		];
		expect(botAccounts([members, [members[1]]], [{ id: 7, name: 'codex' }, { id: 12, name: 'fresh' }])).toEqual([
			{ id: 7, name: 'codex' }, { id: 12, name: 'fresh' }, { id: 9, name: 'zeta' }
		]);
	});
});

test('every reason has a sentence in every language', () => {
	for (const locale of [en, es, th]) {
		const words = locale.bot_rooms as Record<string, string>;
		for (const reason of BOT_ROOM_REASONS) expect(words[`r_${reason}`]).toBeTruthy();
		for (const reason of NOT_SENT_REASONS) expect(words[`ns_${reason}`]).toBeTruthy();
	}
});

test('a room is named with its kind only when another room has the same name', () => {
	const room = (id: string, name: string, type: string) => ({ id, name, type, unprompted: false, granted: false });
	const rooms = [room('a', 'general', 'text'), room('b', 'general', 'voice'), room('c', 'plans', 'planning')];
	const say = (key: string) => key.split('.').at(-1)!;
	expect(rooms.map((one) => botRoomLabel(one, rooms, say))).toEqual(['#general (text)', '#general (voice)', '#plans']);
});
