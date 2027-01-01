import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';

const sent: unknown[] = [];
type Reply = (channelId: string, settings: Record<string, unknown>) => [event: string, payload: object] | null;
/** Like the server: of what it was sent it names these four. */
const taken: Reply = (channelId, settings) => ['channel-settings-updated', Object.fromEntries([['channelId', channelId],
	...Object.entries(settings).filter(([name]) => ['name', 'description', 'forceSpoiler', 'autoDeleteAfter'].includes(name))])];
/** What the server says to new settings of a room. Null: nothing at all. */
let reply = taken;
function aLine() {
	const heard: [string, (payload: unknown) => void][] = [];
	const say = (event: string, payload: object) => { for (const [on, then] of [...heard]) if (on === event) then(payload); };
	return {
		say,
		on(event: string, then: (payload: unknown) => void) { heard.push([event, then]); },
		off(event: string, then: (payload: unknown) => void) { heard.splice(heard.findIndex(([on, one]) => on === event && one === then), 1); },
		emit(...what: unknown[]) {
			sent.push(what);
			const { channelId, settings } = (what[1] ?? {}) as { channelId: string; settings: Record<string, unknown> };
			const answer = what[0] === 'update-channel-settings' ? reply(channelId, settings) : null;
			if (answer) queueMicrotask(() => say(...answer));
		}
	};
}
const fakeSocket = aLine();
/** What the app is connected with now. */
let line: typeof fakeSocket | null = fakeSocket;
const online = writable(true);
const said: unknown[][] = [];
let made: Record<string, unknown> = {};
mock.module('./socketConnection', () => ({ socket: writable<any>(fakeSocket), connected: online, getSocket: () => line }));
mock.module('$lib/wabidb', () => ({ getWabiDB: () => null }));
mock.module('./api', () => ({ createChannelApi: async () => made, deleteChannelApi: async () => {} }));
mock.module('./api/channelAccess', () => ({ ensureChannelMembership: async () => {} }));
/** Who is signed in. */
let account = '1';
mock.module('./authSession', () => ({
	getAuthToken: () => 'token', getStoredDbUserId: () => account, getStoredUsername: () => 'mira',
	authSessionGeneration: () => 1, onAuthSessionCleared: () => () => {}
}));
mock.module('./serverUrl', () => ({ getServerUrl: () => 'https://one.example', resolveServerUrl: () => ({ url: 'https://one.example' }) }));
mock.module('./openingSurfacePreference', () => ({ accountPreferenceKey: (...parts: string[]) => parts.join('|') }));
mock.module('./toast', () => ({ showToast: (...what: unknown[]) => { said.push(what); } }));
mock.module('./groupAccess', () => ({ captureGroupAccess: () => () => true, groupMembership: { acceptsContent: () => true } }));
const { channels, createChannel, settingsAnswer, updateChannelSettings } = await import('./channelStore');
const { initI18n, loadAllMessages } = await import('./i18n');
const originalFetch = globalThis.fetch;
const row = () => get(channels)[0] as { autoDeleteAfter?: unknown };

beforeEach(() => { sent.length = 0; said.length = 0; globalThis.fetch = originalFetch; });

type Answer = () => Promise<Response>;
const gone: Answer = async () => { throw new TypeError('Failed to fetch'); };
const json = (body: unknown, status = 200): Answer => async () => new Response(JSON.stringify(body), { status });
const holds = (label: string) => json({ epochs: [{ fromMicros: 0, label: '24h', durationMs: 86_400_000 }, { fromMicros: 5, label, durationMs: null }] });

/** Somebody picks one hour in a chat. `save` and `read` are what the server says to the change and to the question after it. */
async function pickAnHour(before: object, save: Answer, read: Answer): Promise<void> {
	channels.set([{ id: 'dm-1', name: 'Kai', createdAt: 0, type: 'dm', ...before } as any]);
	globalThis.fetch = (async (_url: string, init?: RequestInit) => (init?.method === 'PUT' ? save() : read())) as unknown as typeof fetch;
	said.length = sent.length = 0;
	await updateChannelSettings('dm-1', { autoDeleteAfter: '1h' });
}

test('a time the server refuses leaves the chat as it was, also when nobody knows how that was', async () => {
	initI18n();
	await loadAllMessages();
	const no = json({ error: 'only admins can change community-channel retention' }, 401);
	for (const before of [{}, { autoDeleteAfter: null }, { autoDeleteAfter: '7d' }]) {
		await pickAnHour(before, no, gone);
		expect('autoDeleteAfter' in row()).toBe('autoDeleteAfter' in before);
		expect(row().autoDeleteAfter).toBe((before as { autoDeleteAfter?: unknown }).autoDeleteAfter);
		// The person hears it in the words of the app, not in those of the browser or the server.
		expect(said).toEqual([['The change was not saved. Your earlier choice still holds.', 'error']]);
		expect(sent).toEqual([]);
	}
});

test('when no answer comes the server is asked what holds now, and nobody guesses', async () => {
	initI18n();
	await loadAllMessages();
	const tired = json({}, 504);
	for (const nothing of [gone, tired]) {
		// It was saved, only the answer got lost.
		await pickAnHour({ autoDeleteAfter: '7d' }, nothing, holds('1h'));
		expect([row().autoDeleteAfter, said.length, sent.length]).toEqual(['1h', 0, 0]);

		// It was not: the earlier time holds, here one that somebody else changed since.
		await pickAnHour({ autoDeleteAfter: '7d' }, nothing, holds('forever'));
		expect([row().autoDeleteAfter, sent.length]).toEqual([null, 0]);
		expect(said).toEqual([['The change was not saved. Your earlier choice still holds.', 'error']]);

		// Nobody knows. Then no time is shown.
		await pickAnHour({ autoDeleteAfter: '7d' }, nothing, nothing);
		expect([row().autoDeleteAfter, sent.length]).toEqual([undefined, 0]);
		expect(said).toEqual([['The server did not answer, so the new time may or may not be saved. Check it before trying again.', 'error']]);

		// The live connection said it, while the answer got lost.
		await pickAnHour({ autoDeleteAfter: '7d' }, async () => {
			channels.update((list) => list.map((room) => ({ ...room, autoDeleteAfter: '1h' })));
			return nothing();
		}, nothing);
		expect([row().autoDeleteAfter, said.length, sent.length]).toEqual(['1h', 0, 0]);
	}
});

/** A change that stays on its way until the test lets the server answer. */
function slowServer(): { asked: string[]; answers: ((response: Response) => void)[] } {
	const asked: string[] = [];
	const answers: ((response: Response) => void)[] = [];
	globalThis.fetch = ((_url: string, init?: RequestInit) => {
		asked.push(init?.method === 'PUT' ? JSON.parse(String(init.body)).retention : '?');
		return new Promise<Response>((resolve) => { answers.push(resolve); });
	}) as unknown as typeof fetch;
	return { asked, answers };
}
const yes = () => new Response('{}');
const turn = () => new Promise((done) => setTimeout(done, 0));

test('of several quick picks only the last one counts, and an answer never undoes a later pick', async () => {
	channels.set([{ id: 'dm-1', name: 'Kai', createdAt: 0, type: 'dm', autoDeleteAfter: '7d' } as any]);
	const { asked, answers } = slowServer();
	const pick = (time: string) => updateChannelSettings('dm-1', { autoDeleteAfter: time });
	const picks = [pick('1h')];
	await turn();
	picks.push(pick('24h'), pick('forever'));
	await turn();
	expect(asked).toEqual(['1h']);
	answers[0](yes());
	await turn();
	expect(row().autoDeleteAfter).toBe('1h');
	// Nobody needs the one in between any more.
	expect(asked).toEqual(['1h', 'forever']);
	answers[1](yes());
	await Promise.all(picks);
	expect(row().autoDeleteAfter).toBe('forever');
	// The time is saved by then. Said a second time over the other connection it could undo a newer one.
	expect([said, sent]).toEqual([[], []]);
});

test('what the live connection said meanwhile is newer than the answer', async () => {
	channels.set([{ id: 'dm-1', name: 'Kai', createdAt: 0, type: 'dm', autoDeleteAfter: '7d' } as any]);
	const { answers } = slowServer();
	const pick = updateChannelSettings('dm-1', { autoDeleteAfter: '1h' });
	await turn();
	channels.update((list) => list.map((room) => ({ ...room, autoDeleteAfter: '30d' })));
	answers[0](yes());
	await pick;
	expect(row().autoDeleteAfter).toBe('30d');
	expect(said).toEqual([]);
});

test('the other settings of a room go along with a time, and the two numbers of a live room only with it', async () => {
	channels.set([{ id: 'r1', name: 'hall', createdAt: 0, type: 'text', autoDeleteAfter: '7d' } as any]);
	globalThis.fetch = (async () => yes()) as unknown as typeof fetch;
	expect(await updateChannelSettings('r1', { autoDeleteAfter: '1h', name: 'kitchen' })).toBe(true);
	await updateChannelSettings('r1', { autoDeleteAfter: 'live', liveTtlMs: 60_000 });
	expect(sent).toEqual([
		['update-channel-settings', { channelId: 'r1', settings: { name: 'kitchen' } }],
		['update-channel-settings', { channelId: 'r1', settings: { autoDeleteAfter: 'live', liveTtlMs: 60_000 } }]
	]);
	expect(get(channels)[0]).toMatchObject({ name: 'kitchen', autoDeleteAfter: 'live' });
});

test('a new name saved together with a time goes out at once, whatever becomes of the time', async () => {
	initI18n();
	await loadAllMessages();
	const no = json({ error: 'only admins can change community-channel retention' }, 401);
	for (const [save, words] of [
		[gone, 'The server did not answer, so the new time may or may not be saved. Check it before trying again.'],
		[no, 'The change was not saved. Your earlier choice still holds.']
	] as const) {
		channels.set([{ id: 'r1', name: 'hall', createdAt: 0, type: 'text', autoDeleteAfter: '7d' } as any]);
		sent.length = said.length = 0;
		globalThis.fetch = (async (_url: string, init?: RequestInit) => (init?.method === 'PUT' ? save() : gone())) as unknown as typeof fetch;
		await updateChannelSettings('r1', { autoDeleteAfter: '1h', name: 'kitchen' });
		expect(sent).toEqual([['update-channel-settings', { channelId: 'r1', settings: { name: 'kitchen' } }]]);
		expect(said).toEqual([[words, 'error']]);
		expect(get(channels)[0].name).toBe('kitchen');
	}
	// The time is still on its way when the room gets yet another name. That one is the last word.
	sent.length = 0;
	const { answers } = slowServer();
	const saves = [updateChannelSettings('r1', { autoDeleteAfter: '1h', name: 'cellar' })];
	await turn();
	saves.push(updateChannelSettings('r1', { name: 'attic' }));
	await turn();
	answers[0](yes());
	expect([await Promise.all(saves), get(channels)[0].name, row().autoDeleteAfter]).toEqual([[true, true], 'attic', '1h']);
	expect(sent.map((what) => (what as any)[1].settings.name)).toEqual(['cellar', 'attic']);
});

test('what still waits when another account signs in is not done in its name', async () => {
	channels.set([{ id: 'r1', name: 'hall', createdAt: 0, type: 'voice', autoDeleteAfter: '7d', voiceSettings: { userLimit: 5 } } as any]);
	const { answers } = slowServer();
	const saves = [updateChannelSettings('r1', { autoDeleteAfter: '1h' }), updateChannelSettings('r1', { voiceSettings: { userLimit: 3 } })];
	await turn();
	// Those two are on their way, and these wait behind them.
	saves.push(updateChannelSettings('r1', { autoDeleteAfter: '24h' }), updateChannelSettings('r1', { voiceSettings: { userLimit: 4 } }));
	await turn();
	expect(answers).toHaveLength(2);
	try {
		account = '2';
		for (const answer of answers.splice(0)) answer(yes());
		expect(await Promise.all(saves)).toEqual([false, false, false, false]);
	} finally { account = '1'; }
	expect([answers, said]).toEqual([[], []]);
	expect(get(channels)[0]).toMatchObject({ autoDeleteAfter: '7d', voiceSettings: { userLimit: 5 } });
});

test('without a line nothing looks saved, and the person hears it', async () => {
	initI18n();
	await loadAllMessages();
	const refused = ['The change was not saved. Your earlier choice still holds.', 'error'];
	for (const settings of [{ name: 'kitchen' }, { autoDeleteAfter: '1h', name: 'kitchen' }]) {
		channels.set([{ id: 'r1', name: 'hall', createdAt: 0, type: 'text', autoDeleteAfter: '7d' } as any]);
		sent.length = said.length = 0;
		line = null;
		await updateChannelSettings('r1', settings);
		expect([get(channels)[0].name, row().autoDeleteAfter, sent, said]).toEqual(['hall', '7d', [], [refused]]);
	}
	line = fakeSocket;
});

test('without a line, or when it goes away in the middle, nobody hears that all of it was lost, or that all of it is saved', async () => {
	initI18n();
	await loadAllMessages();
	const look = ['The server did not answer, so some of your changes may not be saved. Open the settings and check.', 'error'];
	const some = ['Some of your changes were not saved. Open the settings and check.', 'error'];
	const refused = ['The change was not saved. Your earlier choice still holds.', 'error'];
	/** `stands`: the line is there at first, and goes away while the time or the voice rules are on their way. */
	const save = async (settings: object, answers: Answer, stands = false) => {
		channels.set([{ id: 'r1', name: 'hall', createdAt: 0, type: 'voice', autoDeleteAfter: '7d', voiceSettings: { userLimit: 5 } } as any]);
		said.length = sent.length = 0;
		online.set(stands);
		globalThis.fetch = (async () => { online.set(false); return answers(); }) as unknown as typeof fetch;
		const all = await updateChannelSettings('r1', settings as never);
		const { name, autoDeleteAfter, voiceSettings } = get(channels)[0];
		expect(sent).toHaveLength(stands ? 1 : 0);
		return [all, name, autoDeleteAfter, voiceSettings?.userLimit];
	};
	const three = json({ voiceSettings: { userLimit: 3 } });
	// The time or the voice rules got there, the name did not.
	expect(await save({ autoDeleteAfter: '1h', name: 'kitchen' }, json({}))).toEqual([false, 'hall', '1h', 5]);
	expect(said).toEqual([some]);
	expect(await save({ voiceSettings: { userLimit: 3 }, name: 'kitchen' }, three)).toEqual([false, 'hall', '7d', 3]);
	expect(said).toEqual([some]);
	// The name had just gone out. Whether it got there nobody knows.
	expect(await save({ autoDeleteAfter: '1h', name: 'kitchen' }, json({}), true)).toEqual([false, 'hall', '1h', 5]);
	expect(said).toEqual([look]);
	// Nothing else was changed, so nothing is missing.
	expect(await save({ autoDeleteAfter: '1h' }, json({}))).toEqual([true, 'hall', '1h', 5]);
	expect(await save({ voiceSettings: { userLimit: 3 } }, three)).toEqual([true, 'hall', '7d', 3]);
	expect(said).toEqual([]);
	// No answer about the voice rules: they may be saved or not, and that is not said in the words of the browser.
	expect(await save({ voiceSettings: { userLimit: 3 } }, gone)).toEqual([false, 'hall', '7d', 5]);
	expect(said).toEqual([look]);
	// The server refused the time, and the name did not get there: all is as it was.
	expect(await save({ autoDeleteAfter: '1h', name: 'kitchen' }, json({}, 403))).toEqual([false, 'hall', '7d', 5]);
	expect(said).toEqual([refused]);
	online.set(true);
	// With nothing to save there is nothing to say, line or not.
	line = null;
	expect(await save({}, gone)).toEqual([true, 'hall', '7d', 5]);
	line = fakeSocket;
	expect(said).toEqual([]);
});

test('a new name is saved when the server says so, and only then', async () => {
	initI18n();
	await loadAllMessages();
	const look = 'The server did not answer, so some of your changes may not be saved. Open the settings and check.';
	const patience = settingsAnswer.within;
	const save = async (answers: Reply, within = patience) => {
		channels.set([{ id: 'r1', name: 'hall', description: 'Say hi', createdAt: 0, type: 'text' } as any]);
		said.length = 0;
		online.set(true);
		reply = answers;
		settingsAnswer.within = within;
		const all = await updateChannelSettings('r1', { name: 'kitchen', description: '' });
		return [all, get(channels)[0].name, get(channels)[0].description, ...said.map(([words]) => words)];
	};
	const before = [false, 'hall', 'Say hi'];
	try {
		expect(await save(taken)).toEqual([true, 'kitchen', '']);
		// The line is dead and nobody has noticed. What the server says about another room is no answer.
		expect(await save(() => null, 5)).toEqual([...before, look]);
		expect(await save((_, settings) => taken('r2', settings), 5)).toEqual([...before, look]);
		// It breaks while the answer is on its way.
		expect(await save(() => { online.set(false); return null; })).toEqual([...before, look]);
		for (const room of [{ channelId: 'r1' }, {}]) {
			expect(await save(() => ['channel-settings-error', { ...room, error: 'Choose another description' }])).toEqual([...before, 'Choose another description']);
		}
		expect(await save(() => ['channel-settings-error', { channelId: 'r1' }])).toEqual([...before, 'The change was not saved. Your earlier choice still holds.']);
	} finally {
		settingsAnswer.within = patience;
		reply = taken;
		online.set(true);
	}
});

describe('saves under way at the same time', () => {
	const look = ['The server did not answer, so some of your changes may not be saved. Open the settings and check.', 'error'];
	const patience = settingsAnswer.within;
	const save = (settings: object, room = 'r1') => updateChannelSettings(room, settings as never);
	const shown = () => get(channels).map(({ name, description }) => `${name}: ${description}`);
	/** All that can happen without an answer, and before any time is up. */
	const soon = async () => { for (let n = 0; n < 50; n++) await Promise.resolve(); };
	beforeEach(async () => {
		initI18n();
		await loadAllMessages();
		channels.set([{ id: 'r1', name: 'hall', description: 'Say hi', createdAt: 0, type: 'text' }, { id: 'r2', name: 'shop', description: 'Open', createdAt: 0, type: 'text' }] as any);
	});
	afterEach(() => { settingsAnswer.within = patience; reply = taken; online.set(true); });

	test('each save of a room has an answer of its own', async () => {
		for (const [second, words] of [
			[() => ['channel-settings-error', { channelId: 'r1', error: 'Choose another description' }], ['Choose another description', 'error']],
			[() => { online.set(false); return null; }, look]
		] as [Reply, string[]][]) {
			channels.update(([hall, shop]) => [{ ...hall, name: 'hall' }, shop]);
			reply = (room, settings) => ('name' in settings ? taken : second)(room, settings);
			const saves = [save({ name: 'kitchen' }), save({ description: 'Tea at six' })];
			expect(shown()[0]).toBe('kitchen: Tea at six');
			expect([await Promise.all(saves), shown()[0], said.splice(0)]).toEqual([[true, false], 'kitchen: Say hi', [words]]);
			online.set(true);
		}
	});

	test('an answer that comes late confirms nothing that was saved after it', async () => {
		settingsAnswer.within = 5;
		let late: ReturnType<Reply> = null;
		reply = (room, settings) => { late = taken(room, settings); return null; };
		expect(await save({ name: 'kitchen' })).toBe(false);
		const first = late;
		reply = () => first;
		expect([await save({ description: 'Tea at six' }), shown()[0], said]).toEqual([false, 'hall: Say hi', [look, look]]);
	});

	test('two names in a row and no answer to either: the room has the name again that the server knows', async () => {
		settingsAnswer.within = 5;
		reply = () => null;
		const saves = [save({ name: 'kitchen' }), save({ name: 'attic' })];
		await soon();
		// The second one goes out when the first is through, and its name stays on the screen until then.
		expect([sent.length, shown()[0], await saves[0], shown()[0], await saves[1], shown()[0], sent.length])
			.toEqual([1, 'attic: Say hi', false, 'attic: Say hi', false, 'hall: Say hi', 2]);
		// Only the first one gets there.
		reply = (room, settings) => (settings.name === 'kitchen' ? taken(room, settings) : null);
		expect([await Promise.all([save({ name: 'kitchen' }), save({ name: 'attic' })]), shown()[0]]).toEqual([[true, false], 'kitchen: Say hi']);
	});

	test('another room does not wait, and a refusal that names no room ends neither of two', async () => {
		reply = () => null;
		const saves = [save({ name: 'kitchen' }), save({ name: 'attic' }, 'r2')];
		await soon();
		expect(sent.length).toBe(2);
		fakeSocket.say('channel-settings-error', { error: 'Failed to update settings' });
		for (const [room, name] of [['r1', 'kitchen'], ['r2', 'attic']]) fakeSocket.say(...taken(room, { name })!);
		expect([await Promise.all(saves), shown(), said]).toEqual([[true, true], ['kitchen: Say hi', 'attic: Open'], []]);
	});

	test('the numbers of a live room that wait behind another save do not undo a time picked since', async () => {
		globalThis.fetch = (async () => yes()) as unknown as typeof fetch;
		reply = () => null;
		const saves = [save({ name: 'kitchen' }), save({ autoDeleteAfter: 'live', liveCap: 50 })];
		await turn();
		await save({ autoDeleteAfter: '7d' });
		fakeSocket.say(...taken('r1', { name: 'kitchen' })!);
		expect([await Promise.all(saves), sent.length, row().autoDeleteAfter]).toEqual([[true, true], 1, '7d']);
	});
});

test('a switch the server does not keep goes back, and the person hears it', async () => {
	initI18n();
	await loadAllMessages();
	const save = async (settings: object) => {
		channels.set([{ id: 'r1', name: 'hall', createdAt: 0, type: 'text' } as any]);
		said.length = 0;
		const all = await updateChannelSettings('r1', settings as never);
		const { name, watchQueueEnabled, persistMessages } = get(channels)[0];
		return [all, name, Boolean(watchQueueEnabled), Boolean(persistMessages), ...said.map(([words]) => words)];
	};
	expect(await save({ watchQueueEnabled: true })).toEqual([false, 'hall', false, false, 'The change was not saved. Your earlier choice still holds.']);
	expect(await save({ persistMessages: true, name: 'kitchen' }))
		.toEqual([false, 'kitchen', false, false, 'Some of your changes were not saved. Open the settings and check.']);
});

test('voice rules the server refuses are said in its words, and the rest goes out', async () => {
	channels.set([{ id: 'r1', name: 'hall', createdAt: 0, type: 'voice', voiceSettings: { userLimit: 5 } } as any]);
	globalThis.fetch = (async () => json({ error: 'Only the owner can change who speaks.' }, 403)()) as unknown as typeof fetch;
	expect(await updateChannelSettings('r1', { voiceSettings: { listenOnlySpeakers: 'owner' }, name: 'kitchen' })).toBe(false);
	expect(said).toEqual([['Only the owner can change who speaks.', 'error']]);
	expect(sent).toEqual([['update-channel-settings', { channelId: 'r1', settings: { name: 'kitchen' } }]]);
	expect(get(channels)[0]).toMatchObject({ name: 'kitchen', voiceSettings: { userLimit: 5 } });
});

test('an older Live, or one that was skipped, does not say its time once more after a later pick', async () => {
	channels.set([{ id: 'r1', name: 'hall', createdAt: 0, type: 'text', autoDeleteAfter: '24h' } as any]);
	const { asked, answers } = slowServer();
	const save = (settings: object) => updateChannelSettings('r1', settings as never);
	const saves = [save({ autoDeleteAfter: 'live', liveTtlMs: 600_000 })];
	await turn();
	saves.push(save({ autoDeleteAfter: 'live', liveCap: 50, name: 'kitchen' }), save({ autoDeleteAfter: '7d' }));
	await turn();
	answers[0](yes());
	await turn();
	answers[1](yes());
	await Promise.all(saves);
	expect(asked).toEqual(['live', '7d']);
	// What else was changed in them still goes out.
	expect(sent).toEqual([['update-channel-settings', { channelId: 'r1', settings: { name: 'kitchen' } }]]);
	expect(row().autoDeleteAfter).toBe('7d');
});

test('a room somebody just made knows its time when the server says it', async () => {
	for (const [answer, known] of [[{ autoDeleteAfter: 'live' }, true], [{ autoDeleteAfter: null }, true], [{}, false]] as const) {
		channels.set([]);
		made = { id: 'ch_1', name: 'new room', channel_type: 'text', position: 0, parent_id: null, ...answer };
		await createChannel('new room');
		expect('autoDeleteAfter' in row()).toBe(known);
		expect(row().autoDeleteAfter).toBe((answer as { autoDeleteAfter?: unknown }).autoDeleteAfter);
	}
});
