/**
 * The companion's two screens, rendered from the real components.
 *
 * These are not pictures: they are the markup the app produces for each state — the words
 * somebody reads, the row that is current, the address a door leads to. What they cannot
 * show is layout and colour (there is no browser engine in the check runner); those are
 * recorded in `docs/testing/DISCORD_COMPANION_2026-12-31.md`.
 */
import { beforeEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { registerSvelteServerPlugin } from '../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { default: DiscordSidebar } = await import('./../components/DiscordSidebar.svelte');
const { default: DiscordWorkspace } = await import('./../components/DiscordWorkspace.svelte');
const companion = await import('$lib/discord/discordCompanion');
type Status = import('$lib/discord/discordTypes').DiscordStatus;

const sidebar = (): string => render(DiscordSidebar as never, { props: {} } as never).body;
const workspace = (): string => render(DiscordWorkspace as never, { props: {} } as never).body;

const guilds = [
	{ id: '1047291038472619000', name: 'AI Game Jam', iconUrl: null, owner: false, permissions: '104324673' },
	{ id: '1047291038472619001', name: 'Friends', iconUrl: null, owner: true, permissions: '0' }
];

function ready(status: Partial<Status>): void {
	companion.discordConnection.set({
		phase: 'ready',
		status: {
			configured: true,
			redirectUri: 'https://wabi.example/api/discord/link/callback',
			linked: false,
			account: null,
			guilds: [],
			linkedAt: null,
			scopes: [],
			...status
		},
		errorKey: null,
		linking: false
	});
}

function linked(): void {
	ready({
		linked: true,
		account: { id: '1047291038472619999', username: 'mira', globalName: 'Mira', avatarUrl: null },
		guilds,
		linkedAt: '2026-12-31T10:00:00Z',
		scopes: ['identify', 'guilds']
	});
}

beforeEach(() => {
	companion.discordConnection.set({ phase: 'idle', status: null, errorKey: null, linking: false });
	companion.discordView.set('server');
	companion.selectedDiscordGuildId.set(null);
});

test('a server that has not set Discord up says so, and still offers the browser', () => {
	ready({ configured: false });
	const shown = sidebar();
	expect(shown).toContain('Discord is not set up on this server');
	expect(shown).toContain('href="https://discord.com/channels/@me"');
	expect(shown).not.toContain('Connect Discord');
	expect(workspace()).toContain('WABI_DISCORD_CLIENT_ID');
	expect(workspace()).toContain('https://wabi.example/api/discord/link/callback');
});

test('a link outlives the credentials of the server it was made on', () => {
	// A server that drops its Discord application does not take somebody's own record away: the
	// rail still says the account is connected, the list is still there, and the way out with it.
	ready({ configured: false, linked: true, account: { id: '1047291038472619999', username: 'mira', globalName: 'Mira', avatarUrl: null }, guilds });
	expect(get(companion.discordRailState)).toBe('linked');
	const shown = sidebar();
	expect(shown).toContain('AI Game Jam');
	expect(shown).not.toContain('Discord is not set up on this server');
	expect(workspace()).not.toContain('WABI_DISCORD_CLIENT_ID');
});

test('a server with no connection asks for one and says what is read', () => {
	ready({});
	const shown = sidebar();
	expect(shown).toContain('Connect your Discord account');
	expect(shown).toContain('Connect Discord');
	expect(shown).toContain('no Discord token is kept');
	// No server list exists before the answer, so no row can be pressed.
	expect(shown).not.toContain('AI Game Jam');
});

test('the servers Discord sent are the list, with what this person may do there', () => {
	linked();
	const shown = sidebar();
	expect(shown).toContain('AI Game Jam');
	expect(shown).toContain('Friends');
	expect(shown).toContain('Owner');
	// The first server is the one that opens when nothing is remembered.
	expect(shown).toContain('aria-current="page"');
	expect(shown).toContain('Mira');
});

test('one server is current, and choosing another moves it', () => {
	linked();
	const before = sidebar().match(/<button[^>]*class="discord-row[^"]*"[\s\S]*?<\/button>/g) ?? [];
	expect(before).toHaveLength(2);
	// A server this person runs stands first, and opens when nothing else is remembered.
	expect(before[0]).toContain('Friends');
	expect(before[0]).toContain('aria-current="page"');
	expect(before[1]).not.toContain('aria-current="page"');

	companion.selectDiscordGuild('1047291038472619000');
	const after = sidebar().match(/<button[^>]*class="discord-row[^"]*"[\s\S]*?<\/button>/g) ?? [];
	expect(after[1]).toContain('aria-current="page"');
	expect(after[1]).toContain('AI Game Jam');
	expect(after[0]).not.toContain('aria-current="page"');
});

test('the server page leads to Discord itself and never copies its content', () => {
	linked();
	companion.selectDiscordGuild('1047291038472619000');
	const shown = workspace();
	expect(shown).toContain('https://discord.com/channels/1047291038472619000');
	expect(shown).toContain('AI Game Jam');
	expect(shown).toContain('Channels, messages and voice stay in Discord');
	expect(shown).toContain('Why Discord does not open inside Wabi');
	expect(shown).toContain('no message is passed to an AI');
});

test('the server page leaves the person on Discord\u2019s host only', () => {
	linked();
	const shown = workspace();
	for (const href of shown.match(/href="([^"]+)"/g) ?? []) {
		const address = href.slice(6, -1);
		if (address.startsWith('#')) continue;
		expect(address.startsWith('https://discord.com/')).toBe(true);
	}
});

test('the connection page shows what was shared, and how to take it away', () => {
	linked();
	companion.showDiscordConnection();
	const shown = workspace();
	expect(shown).toContain('Your name and picture');
	expect(shown).toContain('The servers you are in');
	expect(shown).toContain('Disconnect Discord');
	expect(shown).toContain('Refresh from Discord');
	expect(shown).toContain('Only you can see this connection');
	expect(shown).toContain('No Discord token is kept');
});

test('a failed answer says so where the list would be, and offers the retry', () => {
	companion.discordConnection.set({ phase: 'error', status: null, errorKey: 'discord.error_sign_in', linking: false });
	expect(sidebar()).toContain('Sign in again to see your Discord servers.');
	expect(sidebar()).toContain('Try again');
	expect(workspace()).toContain('Sign in again to see your Discord servers.');
});

test('asking is a loading state, not an empty column', () => {
	companion.discordConnection.set({ phase: 'loading', status: null, errorKey: null, linking: false });
	expect(sidebar()).toContain('aria-busy="true"');
	expect(workspace()).toContain('Asking this server…');
});

test('finishing at Discord is its own state, with a way to carry on by hand', () => {
	ready({ linked: false });
	companion.discordConnection.update((state) => ({ ...state, linking: true }));
	const shown = workspace();
	expect(shown).toContain('Finishing in Discord');
	expect(shown).toContain('I finished in Discord');
});

test('an account with no servers is told what to do, not shown an empty box', () => {
	ready({ linked: true, guilds: [], account: { id: '5', username: 'mira', globalName: 'Mira', avatarUrl: null } });
	expect(sidebar()).toContain('No servers yet');
	expect(workspace()).toContain('Choose a Discord server');
});
