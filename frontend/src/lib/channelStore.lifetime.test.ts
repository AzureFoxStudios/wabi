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

test('a time that could not be saved leaves the chat as it was, also when nobody knows how that was', async () => {
	initI18n();
	await loadAllMessages();
	const failures = [
		(async () => { throw new TypeError('Failed to fetch'); }),
		(async () => new Response(JSON.stringify({ error: 'only admins can change community-channel retention' }), { status: 401 }))
	];
	for (const fail of failures) for (const before of [{}, { autoDeleteAfter: null }, { autoDeleteAfter: '7d' }]) {
		channels.set([{ id: 'dm-1', name: 'Kai', createdAt: 0, type: 'dm', ...before } as any]);
		globalThis.fetch = fail as unknown as typeof fetch;
		said.length = 0;
		await updateChannelSettings('dm-1', { autoDeleteAfter: '1h' });
		expect('autoDeleteAfter' in row()).toBe('autoDeleteAfter' in before);
		expect(row().autoDeleteAfter).toBe((before as { autoDeleteAfter?: unknown }).autoDeleteAfter);
		// The person hears it in the words of the app, not in those of the browser or the server.
		expect(said).toEqual([['The change was not saved. Your earlier choice still holds.', 'error']]);
		expect(sent).toEqual([]);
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
