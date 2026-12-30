import { beforeEach, expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';

const sent: unknown[] = [];
const fakeSocket = { on() {}, off() {}, emit(...what: unknown[]) { sent.push(what); } };
const said: unknown[][] = [];
let made: Record<string, unknown> = {};
mock.module('./socketConnection', () => ({ socket: writable<any>(fakeSocket), connected: writable(true), getSocket: () => fakeSocket }));
mock.module('$lib/wabidb', () => ({ getWabiDB: () => null }));
mock.module('./api', () => ({ createChannelApi: async () => made, deleteChannelApi: async () => {} }));
mock.module('./api/channelAccess', () => ({ ensureChannelMembership: async () => {} }));
mock.module('./authSession', () => ({
	getAuthToken: () => 'token', getStoredDbUserId: () => '1', getStoredUsername: () => 'mira',
	authSessionGeneration: () => 1, onAuthSessionCleared: () => () => {}
}));
mock.module('./serverUrl', () => ({ getServerUrl: () => 'https://one.example' }));
mock.module('./openingSurfacePreference', () => ({ accountPreferenceKey: (...parts: string[]) => parts.join('|') }));
mock.module('./toast', () => ({ showToast: (...what: unknown[]) => { said.push(what); } }));
mock.module('./groupAccess', () => ({ captureGroupAccess: () => () => true, groupMembership: { acceptsContent: () => true } }));
const { channels, createChannel, updateChannelSettings } = await import('./channelStore');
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
	await updateChannelSettings('r1', { autoDeleteAfter: '1h', name: 'kitchen' });
	await updateChannelSettings('r1', { autoDeleteAfter: 'live', liveTtlMs: 60_000 });
	expect(sent).toEqual([
		['update-channel-settings', { channelId: 'r1', settings: { name: 'kitchen' } }],
		['update-channel-settings', { channelId: 'r1', settings: { autoDeleteAfter: 'live', liveTtlMs: 60_000 } }]
	]);
	expect(get(channels)[0]).toMatchObject({ name: 'kitchen', autoDeleteAfter: 'live' });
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
