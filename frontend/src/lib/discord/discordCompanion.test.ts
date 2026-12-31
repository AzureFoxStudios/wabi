/** The connection as the page sees it, and the markup each state makes. The whole way with a browser and a server: `scripts/discord-browser-smoke.mjs`. */
import { beforeEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { registerSvelteServerPlugin } from '../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { default: Sidebar } = await import('../components/DiscordSidebar.svelte');
const { default: Workspace } = await import('../components/DiscordWorkspace.svelte');
const companion = await import('./discordCompanion');
const { DiscordError } = await import('./discordApi');
const { readStatus } = await import('./discordLinks');
type Api = import('./discordApi').DiscordApi;

const empty = readStatus({ configured: true });
const linked = readStatus({
	configured: true,
	linked: true,
	account: { id: '5', username: 'mira', globalName: 'Mira' },
	guilds: [{ id: '11', name: 'AI Game Jam', permissions: '0', members: 3268 }, { id: '12', name: 'Friends', owner: true }],
	places: [{ guildId: '12', channelId: '99', name: 'general' }],
	linkedAt: '2027-01-01T00:00:00Z'
});
const waiting = { ticket: 't', proof: 'p', authorizeUrl: 'https://discord.com/oauth2/authorize?state=t', until: Date.now() + 60_000 };
const api = (over: Partial<Api>): void => companion.useDiscordApi({ status: async () => linked, start: async () => { throw new DiscordError('busy'); }, complete: async () => linked, places: async () => linked, unlink: async () => empty, ...over });
const state = (over: object): void => companion.discord.set({ status: null, loading: false, busy: false, trouble: null, waiting: null, code: '', ...over });
const page = (props = {}): string => render(Workspace as never, { props } as never).body;
const column = (): string => render(Sidebar as never, { props: {} } as never).body;

beforeEach(() => {
	api({});
	state({});
	companion.discordView.set('list');
});

test('a tile only where there is something behind it', () => {
	expect(get(companion.discordOffered)).toBe(false);
	state({ status: empty });
	expect(get(companion.discordOffered)).toBe(true);
	state({ status: { ...linked, configured: false } });
	expect(get(companion.discordOffered)).toBe(true);
});

test('not connected: one button, and Discord is reachable anyway', () => {
	state({ status: empty });
	expect(page()).toContain('Connect Discord');
	expect(page()).toContain('href="https://discord.com/channels/@me"');
	state({ status: readStatus({}) });
	expect(page()).not.toContain('Connect Discord');
	expect(page()).toContain('href="https://discord.com/channels/@me"');
});

test('waiting for Discord: the code can be typed and the window opened again', () => {
	state({ status: empty, waiting });
	expect(page()).toContain('id="discord-code"');
	expect(page()).toContain('href="https://discord.com/oauth2/authorize?state=t"');
	state({ status: empty, waiting, trouble: 'wrong_code' });
	expect(page()).toContain('role="alert"');
});

test('beside the column the stage shows a server, with its channels as links to Discord', () => {
	state({ status: linked });
	expect(column()).toContain('AI Game Jam');
	const shown = page();
	expect(shown).toContain('>Friends</h1>');
	expect(shown).toContain('href="https://discord.com/channels/12/99"');
	companion.showGuild('11');
	expect(page()).toContain('3,268 members');
	expect(page()).not.toContain('channels/12/99');
});

test('on a phone the list comes first and its rows go to the Discord app', () => {
	state({ status: linked });
	expect(page({ phone: true })).toContain('href="https://discord.com/channels/11"');
	expect(page({ phone: true })).not.toContain('</h1>');
	expect(page({ alone: true })).not.toContain('href="https://discord.com/channels/11"');
});

test('no answer keeps the list that is there', async () => {
	state({ status: linked });
	api({ status: async () => { throw new DiscordError('no_answer'); } });
	await companion.loadDiscord();
	expect(get(companion.discord)).toMatchObject({ status: linked, trouble: 'no_answer', loading: false });
});

test('a slow answer from before does not bring a disconnected account back', async () => {
	state({ status: linked });
	let answer = (_: typeof linked) => {};
	api({ status: () => new Promise((resolve) => (answer = resolve)) });
	const slow = companion.loadDiscord();
	await companion.disconnectDiscord();
	answer(linked);
	await slow;
	expect(get(companion.discord).status?.linked).toBe(false);
});

test('opening Discord while the server is still answering loses neither the answer nor the buttons', async () => {
	state({ status: empty, waiting });
	let answer = (_: typeof linked) => {};
	api({ complete: () => new Promise((resolve) => (answer = resolve)), status: async () => empty });
	const done = companion.finishDiscord('AAAABBBB');
	companion.openDiscord();
	answer(linked);
	expect(await done).toBe(true);
	expect(get(companion.discord)).toMatchObject({ busy: false, waiting: null, status: { linked: true } });
	companion.closeDiscord();
});

test('while a refresh waits for Discord, the servers can still be opened', () => {
	state({ status: linked, waiting });
	companion.showGuild('11');
	expect(page()).toContain('>AI Game Jam</h1>');
	companion.discordView.set('connection');
	expect(page()).toContain('id="discord-code"');
});

test('a wrong code leaves the sign-in open, a used up one ends it', async () => {
	state({ status: empty, waiting });
	api({ complete: async () => { throw new DiscordError('wrong_code'); } });
	expect(await companion.finishDiscord('AAAABBBB')).toBe(false);
	expect(get(companion.discord)).toMatchObject({ waiting, trouble: 'wrong_code' });
	api({ complete: async () => { throw new DiscordError('gone'); } });
	expect(await companion.finishDiscord('AAAABBBB')).toBe(false);
	expect(get(companion.discord)).toMatchObject({ waiting: null, trouble: 'gone' });
	state({ status: empty, waiting });
	api({});
	expect(await companion.finishDiscord('AAAABBBB')).toBe(true);
	expect(get(companion.discord)).toMatchObject({ waiting: null, trouble: null, status: { linked: true } });
});
