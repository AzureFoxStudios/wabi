import { describe, expect, test } from 'bun:test';
import en from './i18n/locales/en.json';
import es from './i18n/locales/es.json';
import th from './i18n/locales/th.json';
import {
	BOT_ROOM_REASONS,
	NOT_SENT_REASONS,
	loadBotRooms,
	readBotRoomAccess,
	saveBotRooms,
	type BotRoomDeps,
	type Rights
} from './botRoomAccess';

// The owner chooses what an AI may do in which room. The panel may only ever show what the server says
// is saved, one typed password covers one save, and nothing goes to a server or account that is
// no longer the selected one.

const origin = 'https://wabi.example';
const BOT = 7;

type Fault = { status?: number; error?: string; throws?: boolean; appliesAnyway?: boolean; ignored?: boolean };

/** A small stand-in for the server: it holds the bot's rooms and answers like api/bots.rs. */
function rig(options: {
	/** Rooms where it may answer. */
	granted?: string[];
	rights?: Record<string, Rights>;
	refreshed?: boolean;
	stepup?: { status?: number; throws?: boolean };
	faults?: Record<string, Fault[]>;
	reads?: Fault[];
} = {}) {
	const saved = new Map<string, Rights>([...(options.granted ?? []).map((id) => [id, 'answer'] as const), ...Object.entries(options.rights ?? {})]);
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
			const headers = init.headers as Record<string, string>;
			bearers.push(headers.Authorization);
			if (init.method === 'GET') {
				sent.push('read');
				world.onSend('read');
				expect(url).toBe(`${origin}/api/bot/channel-access?botUserId=${BOT}`);
				const fault = reads.shift();
				if (fault?.throws) throw new TypeError('Failed to fetch');
				if (fault?.status) return new Response(JSON.stringify({ error: fault.error ?? 'no' }), { status: fault.status });
				return Response.json({
					botUserId: BOT,
					channels: [...saved].map(([channelId, rights]) => ({ channelId, name: channelId, kind: 'Text', rights })),
					privateChatCount: 2
				});
			}
			expect(url).toBe(`${origin}/api/bot/ais/rights`);
			const body = JSON.parse(String(init.body)) as { botUserId: number; channelId: string; rights: Rights };
			expect(body.botUserId).toBe(BOT);
			const step = `${body.channelId} ${body.rights}`;
			sent.push(step);
			proofs[step] = headers['X-Stepup-Token'];
			world.onSend(step);
			const fault = faults[body.channelId]?.shift();
			const apply = () => { if (body.rights === 'none') saved.delete(body.channelId); else saved.set(body.channelId, body.rights); };
			if (fault?.appliesAnyway) apply();
			if (fault?.throws) throw new TypeError('Failed to fetch');
			if (fault?.status) return new Response(JSON.stringify({ error: fault.error ?? 'no' }), { status: fault.status });
			if (!fault?.ignored) apply();
			return Response.json({ botUserId: BOT, channelId: body.channelId, rights: body.rights });
		},
		wait: async (ms) => { waits.push(ms); world.now += ms; },
		now: () => world.now
	};
	/** The rooms it is let into, and those it is taken out of. */
	const save = (add: string[], remove: string[], password = 'hunter2') => saveBotRooms({
		origin, botUserId: BOT, password, isCurrent: () => world.current,
		changes: [...add.map((id) => ({ id, from: 'none' as const, to: 'answer' as const })), ...remove.map((id) => ({ id, from: 'answer' as const, to: 'none' as const }))]
	}, deps);
	return { deps, saved, sent, proofs, bearers, waits, world, passwords, save };
}

const savedIds = (result: Awaited<ReturnType<typeof saveBotRooms>>) =>
	result.kind === 'done' ? [...result.access.rooms.keys()].sort() : result.kind;

describe('saving a bot’s rooms', () => {
	test('one password covers every room added; removals go first and carry no proof', async () => {
		const r = rig({ granted: ['old'] });
		const result = await r.save(['a', 'b'], ['old']);
		expect(r.sent).toEqual(['stepup', 'old none', 'a answer', 'b answer', 'read']);
		expect(r.passwords).toEqual(['hunter2']);
		expect(r.proofs).toEqual({ 'old none': undefined, 'a answer': 'proof-1', 'b answer': 'proof-1' });
		expect(savedIds(result)).toEqual(['a', 'b']);
		expect(result).toMatchObject({ kind: 'done', failed: [] });
	});

	test('removing rooms asks for no password at all', async () => {
		const r = rig({ granted: ['a', 'b'] });
		const result = await r.save([], ['a'], '');
		expect(r.sent).toEqual(['a none', 'read']);
		expect(savedIds(result)).toEqual(['b']);
	});

	test('a wrong password changes nothing, the removals included', async () => {
		const r = rig({ granted: ['old'], stepup: { status: 401 } });
		expect(await r.save(['a'], ['old'])).toEqual({ kind: 'notSent', reason: 'password' });
		expect(r.sent).toEqual(['stepup']);
		expect([...r.saved.keys()]).toEqual(['old']);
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
		expect(result).toMatchObject({ kind: 'done', failed: [{ id: 'b', wanted: 'answer', reason: 'refused' }, { id: 'gone', wanted: 'answer', reason: 'missing' }] });
	});

	test('a human space, marks that cannot be read, or a channel where no bot works is named as the reason', async () => {
		const r = rig({ faults: {
			closed: [{ status: 400, error: 'This is a human space; make it an AI space before letting a bot in' }],
			unread: [{ status: 409, error: 'The human space settings cannot be read, so no bot can be let in; reset or repair them first' }],
			staff: [{ status: 400, error: 'Bots and addresses cannot work in a staff channel. Pick another channel' }],
			other: [{ status: 400, error: 'Something else' }]
		} });
		const result = await r.save(['closed', 'unread', 'staff', 'other', 'a'], []);
		expect(savedIds(result)).toEqual(['a']);
		expect(result.kind === 'done' && result.failed.map((room) => room.reason)).toEqual(['humanSpace', 'marksUnread', 'noBots', 'refused']);
	});

	test('a failed removal is reported as a room the bot still has', async () => {
		const r = rig({ granted: ['old'], faults: { old: [{ status: 500 }] } });
		const result = await r.save(['a'], ['old']);
		expect(savedIds(result)).toEqual(['a', 'old']);
		expect(result).toMatchObject({ failed: [{ id: 'old', wanted: 'none', reason: 'refused' }] });
	});

	test('what the server shows afterwards decides, not the answer to the request', async () => {
		// The answer was lost but the change was made: not a failure.
		const lost = rig({ faults: { a: [{ throws: true, appliesAnyway: true }] } });
		expect(await lost.save(['a'], [])).toMatchObject({ kind: 'done', failed: [] });
		// The answer said yes but the change is not there: a failure.
		const hollow = rig({ faults: { a: [{ ignored: true }] } });
		expect(await hollow.save(['a', 'b'], [])).toMatchObject({ kind: 'done', failed: [{ id: 'a', wanted: 'answer', reason: 'refused' }] });
		// Also after another room failed: this one was tried, so it is not called "not tried".
		const both = rig({ faults: { a: [{ throws: true }], b: [{ ignored: true }] } });
		expect(await both.save(['a', 'b'], [])).toMatchObject({ failed: [{ id: 'a', reason: 'network' }, { id: 'b', reason: 'refused' }] });
	});

	test('a lost sign-in or lost ownership stops at once; the rest is named as not tried', async () => {
		const signedOut = rig({ faults: { b: [{ status: 401 }] } });
		const result = await signedOut.save(['a', 'b', 'c'], []);
		expect(signedOut.sent).toEqual(['stepup', 'a answer', 'b answer', 'read']);
		expect(result).toMatchObject({ failed: [{ id: 'b', reason: 'signIn' }, { id: 'c', reason: 'notTried' }] });
		const demoted = rig({ granted: ['old'], faults: { old: [{ status: 403 }] } });
		expect(await demoted.save(['a'], ['old'])).toMatchObject({ failed: [{ id: 'old', wanted: 'none', reason: 'owner' }, { id: 'a', wanted: 'answer', reason: 'notTried' }] });
	});

	test('a password proof that ran out mid-save is named as that, not as a lost sign-in', async () => {
		const r = rig({ faults: { b: [{ status: 401 }] } });
		r.world.onSend = (step) => { if (step === 'b answer') r.world.now += 121_000; };
		expect(await r.save(['a', 'b', 'c'], [])).toMatchObject({ failed: [{ id: 'b', reason: 'passwordExpired' }, { id: 'c', reason: 'notTried' }] });
	});

	test('one lost request goes on to the next room; two in a row stop', async () => {
		const once = rig({ faults: { a: [{ throws: true }] } });
		expect(await once.save(['a', 'b'], [])).toMatchObject({ failed: [{ id: 'a', reason: 'network' }] });
		const down = rig({ faults: { a: [{ throws: true }], b: [{ throws: true }] } });
		expect(await down.save(['a', 'b', 'c'], [])).toMatchObject({ failed: [{ id: 'a', reason: 'network' }, { id: 'b', reason: 'network' }, { id: 'c', reason: 'notTried' }] });
		expect(down.sent).not.toContain('c answer');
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
		r.world.onSend = (step) => { if (step === 'a answer') r.world.token = 'access-2'; };
		await r.save(['a', 'b'], []);
		expect(r.bearers).toEqual(['Bearer access-1', 'Bearer access-2', 'Bearer access-2']);
	});

	test('after a switch of server or account nothing more is sent, the password included', async () => {
		const before = rig();
		before.world.current = false;
		expect(await before.save(['a'], ['old'])).toEqual({ kind: 'stopped' });
		expect(before.sent).toEqual([]);

		const during = rig({ granted: ['old'] });
		during.world.onSend = (step) => { if (step === 'old none') during.world.current = false; };
		expect(await during.save(['a', 'b'], ['old'])).toEqual({ kind: 'stopped' });
		expect(during.sent).toEqual(['stepup', 'old none']);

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

describe('less and more in a room the AI has', () => {
	const change = (r: ReturnType<typeof rig>, ...changes: [string, Rights, Rights][]) =>
		saveBotRooms({ origin, botUserId: BOT, changes: changes.map(([id, from, to]) => ({ id, from, to })), password: 'hunter2', isCurrent: () => r.world.current }, r.deps);

	test('only more asks for the password, and less goes first', async () => {
		const r = rig({ rights: { news: 'answer', talk: 'read', shed: 'unasked' } });
		const result = await change(r, ['talk', 'read', 'unasked'], ['news', 'answer', 'read'], ['shed', 'unasked', 'answer']);
		expect(r.sent).toEqual(['stepup', 'news read', 'shed answer', 'talk unasked', 'read']);
		expect(r.proofs).toEqual({ 'news read': undefined, 'shed answer': undefined, 'talk unasked': 'proof-1' });
		expect(result.kind === 'done' && Object.fromEntries([...result.access.rooms.values()].map((room) => [room.id, room.rights]))).toEqual({ news: 'read', talk: 'unasked', shed: 'answer' });
		const less = rig({ rights: { news: 'unasked' } });
		await change(less, ['news', 'unasked', 'read']);
		expect(less.sent).toEqual(['news read', 'read']);
	});

	test('a yes for another right than the server then lists is a failure', async () => {
		const r = rig({ rights: { news: 'answer' }, faults: { news: [{ ignored: true }] } });
		expect(await change(r, ['news', 'answer', 'read'])).toMatchObject({ kind: 'done', failed: [{ id: 'news', wanted: 'read', reason: 'refused' }] });
	});
});

describe('loading a bot’s rooms', () => {
	const load = (r: ReturnType<typeof rig>) => loadBotRooms({ origin, botUserId: BOT, isCurrent: () => r.world.current }, r.deps);

	test('gives the saved rooms with the right in each, and the private chat count', async () => {
		const result = await load(rig({ rights: { a: 'read', b: 'unasked' } }));
		if (result.kind !== 'loaded') throw new Error(result.kind);
		expect(result.access.privateChatCount).toBe(2);
		expect([...result.access.rooms.values()].map((room) => [room.id, room.rights])).toEqual([['a', 'read'], ['b', 'unasked']]);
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
		// A right this app does not know, or none at all, is not shown as another one.
		for (const rights of [undefined, 'everything']) expect(readBotRoomAccess({ botUserId: BOT, channels: [{ channelId: 'x', rights }], privateChatCount: 0 }, BOT)).toBeNull();
		expect(readBotRoomAccess({ botUserId: BOT, channels: [], privateChatCount: 0 }, BOT)).toEqual({ rooms: new Map(), privateChatCount: 0 });
	});
});

test('every reason has a sentence in every language', () => {
	for (const locale of [en, es, th]) {
		const words = locale.bot_rooms as Record<string, string>;
		for (const reason of BOT_ROOM_REASONS) expect(words[`r_${reason}`]).toBeTruthy();
		for (const reason of NOT_SENT_REASONS) expect(words[`ns_${reason}`]).toBeTruthy();
	}
});
