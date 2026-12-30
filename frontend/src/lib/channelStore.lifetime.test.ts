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
		expect([row().autoDeleteAfter, said.length, sent.length]).toEqual(['1h', 0, 1]);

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
		expect([row().autoDeleteAfter, said.length, sent.length]).toEqual(['1h', 0, 1]);
	}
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
