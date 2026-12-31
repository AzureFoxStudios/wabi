/**
 * The connection's states, driven the way the screens drive them.
 *
 * The transport is a stand-in: what is checked is the app's own state machine — asking,
 * finishing at Discord, a link that arrives, a refusal, and taking it away again. The real
 * exchange is `api/discord.rs` and is checked by that module's own tests.
 */
import { beforeEach, expect, mock, test } from 'bun:test';

mock.module('$lib/toast', () => ({ toast: () => ({ close() {} }), showToast: () => {} }));

const { initI18n } = await import('$lib/i18n');
initI18n();
const api = await import('$lib/discord/discordApi');
const companion = await import('$lib/discord/discordCompanion');
const { get } = await import('svelte/store');

const guild = { id: '1047291038472619000', name: 'AI Game Jam', iconUrl: null, owner: false, permissions: '0' };
const emptyStatus = {
	configured: true,
	redirectUri: 'https://wabi.example/api/discord/link/callback',
	linked: false,
	account: null,
	guilds: [],
	linkedAt: null,
	scopes: []
};

function transport(over: Partial<Parameters<typeof api.__setDiscordTransportForTests>[0]> = {}) {
	let linked = false;
	let statusCalls = 0;
	const fake = {
		fixture: true,
		async status() {
			statusCalls += 1;
			return linked
				? { ...emptyStatus, linked: true, guilds: [guild], linkedAt: '2026-12-31T10:00:00Z', scopes: ['identify', 'guilds'] }
				: emptyStatus;
		},
		async start() {
			return { authorizeUrl: 'https://discord.com/oauth2/authorize?client_id=x', expiresIn: 600 };
		},
		async complete() {
			linked = true;
		},
		async unlink() {
			linked = false;
		},
		...over
	};
	api.__setDiscordTransportForTests(fake as never);
	return { fake, calls: () => statusCalls, isLinked: () => linked };
}

beforeEach(() => {
	api.__setDiscordTransportForTests(null);
	companion.discordConnection.set({ phase: 'idle', status: null, errorKey: null, linking: false });
});

test('asking fills the state and the rail knows a connection is missing', async () => {
	transport();
	expect(get(companion.discordRailState)).toBe('unknown');
	await companion.loadDiscordStatus();
	expect(get(companion.discordConnection).phase).toBe('ready');
	expect(get(companion.discordRailState)).toBe('disconnected');
	expect(get(companion.discordGuilds)).toEqual([]);
});

test('a server that has not set Discord up says that instead', async () => {
	transport({ status: async () => ({ ...emptyStatus, configured: false }) } as never);
	await companion.loadDiscordStatus();
	expect(get(companion.discordRailState)).toBe('not-configured');
});

test('connecting goes through Discord and comes back linked', async () => {
	const fake = transport();
	await companion.connectDiscord();
	expect(fake.isLinked()).toBe(true);
	const state = get(companion.discordConnection);
	expect(state.linking).toBe(false);
	expect(state.status?.linked).toBe(true);
	expect(get(companion.discordGuilds).map((one) => one.name)).toEqual(['AI Game Jam']);
	expect(get(companion.discordRailState)).toBe('linked');
	// The first server is open without anybody choosing one.
	expect(get(companion.selectedDiscordGuild)?.name).toBe('AI Game Jam');
});

test('disconnecting forgets only this account’s link', async () => {
	const fake = transport();
	await companion.connectDiscord();
	await companion.disconnectDiscord();
	expect(fake.isLinked()).toBe(false);
	expect(get(companion.discordConnection).status?.linked).toBe(false);
	expect(get(companion.discordRailState)).toBe('disconnected');
});

test('a server that cannot answer leaves a reason, not a blank page', async () => {
	api.__setDiscordTransportForTests({
		fixture: true,
		status: async () => {
			throw new Error('discord.error_sign_in');
		},
		start: async () => ({ authorizeUrl: '', expiresIn: 0 }),
		unlink: async () => {}
	} as never);
	await companion.loadDiscordStatus();
	const state = get(companion.discordConnection);
	expect(state.phase).toBe('error');
	expect(state.errorKey).toBe('discord.error_sign_in');
	expect(get(companion.discordRailState)).toBe('error');
});

test('a second click while the first is finishing does not start a second exchange', async () => {
	let starts = 0;
	transport({ start: async () => { starts += 1; return { authorizeUrl: 'https://discord.com/oauth2/authorize?client_id=x', expiresIn: 600 }; } } as never);
	const first = companion.connectDiscord();
	const second = companion.connectDiscord();
	await Promise.all([first, second]);
	expect(starts).toBe(1);
});

test('a start that fails says so and stops waiting', async () => {
	transport({ start: async () => { throw new Error('discord.error_busy'); } } as never);
	await companion.connectDiscord();
	const state = get(companion.discordConnection);
	expect(state.linking).toBe(false);
	expect(state.errorKey).toBe('discord.error_busy');
});

test('the rail tile toggles the companion and the way back keeps Wabi as it was', () => {
	companion.openDiscordCompanion();
	expect(get(companion.discordPlace)).toBe('discord');
	companion.closeDiscordCompanion();
	expect(get(companion.discordPlace)).toBe('wabi');
});

test('choosing a server remembers it, and the connection page is its own view', () => {
	companion.selectDiscordGuild('1047291038472619000');
	expect(get(companion.discordView)).toBe('server');
	companion.showDiscordConnection();
	expect(get(companion.discordView)).toBe('connection');
});
