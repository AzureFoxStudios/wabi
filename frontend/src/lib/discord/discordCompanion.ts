/**
 * The Discord companion's place in the shell, and the one connection behind it.
 *
 * `discordPlace` says which workspace the person is looking at. Going back to Wabi does not
 * rebuild anything: `MainLayout.svelte` keeps the Wabi stage mounted and only hides it, so
 * the project, the open tab and every scroll position are exactly where they were. What this
 * module adds is the switch and the connection state, never a second navigation.
 *
 * Nothing here reads Discord's content. The server asks Discord for `identify` and `guilds`
 * once, while the person finishes in Discord's own window, and keeps the name, picture
 * address and server list it answered with (`api/discord.rs`).
 */
import { derived, get, writable } from 'svelte/store';
import { browser } from '$app/environment';
import { _ } from '$lib/i18n';
import { toast } from '$lib/toast';
import { discordTransport } from './discordApi';
import { pickSelectedGuild, sortGuilds } from './discordLinks';
import type { DiscordConnectionState, DiscordGuild } from './discordTypes';

/** Which companion the person is looking at. Wabi is the default and the way back. */
export type DiscordPlace = 'wabi' | 'discord';

const SELECTED_GUILD_KEY = 'wabi:discord:selected-guild';
/** The name the server's return page calls out on (`callback_page` in `api/discord.rs`). */
const RETURN_CHANNEL = 'wabi-discord';

/** The two pages the companion itself has: a server's card, or the connection behind it. */
export type DiscordView = 'server' | 'connection';

export const discordPlace = writable<DiscordPlace>('wabi');
/** Opening a server from the list always shows the server, never the connection page. */
export const discordView = writable<DiscordView>('server');
export const discordOpen = derived(discordPlace, (place) => place === 'discord');

export const discordConnection = writable<DiscordConnectionState>({
	phase: 'idle',
	status: null,
	errorKey: null,
	linking: false
});

function rememberedGuild(): string | null {
	if (!browser) return null;
	try {
		return localStorage.getItem(SELECTED_GUILD_KEY);
	} catch {
		return null;
	}
}

export const selectedDiscordGuildId = writable<string | null>(rememberedGuild());

export const discordGuilds = derived(discordConnection, (connection) =>
	connection.status ? sortGuilds(connection.status.guilds) : []
);

/** The server whose page is open; the first one when the remembered one is gone. */
export const selectedDiscordGuild = derived([discordGuilds, selectedDiscordGuildId], ([guilds, id]) =>
	pickSelectedGuild(guilds, id)
);

/**
 * The rail's mark: whether there is anything to open at all, so the tile can say a connection
 * is missing without opening the companion to find out.
 */
export const discordRailState = derived(discordConnection, (connection) => {
	if (connection.phase === 'ready' && connection.status) {
		// A record outlives the server's credentials: someone whose server lost its Discord
		// application can still open this and take their own link away.
		if (connection.status.linked) return 'linked' as const;
		if (!connection.status.configured) return 'not-configured' as const;
		return 'disconnected' as const;
	}
	return connection.phase === 'error' ? ('error' as const) : ('unknown' as const);
});

export function openDiscordCompanion(): void {
	if (get(discordPlace) === 'discord') return;
	discordPlace.set('discord');
	// Opening the companion lands on a server's page; the connection has its own row.
	discordView.set('server');
	// Opening the door is also the moment to ask, unless an answer is already here.
	const connection = get(discordConnection);
	if (connection.phase === 'idle') void loadDiscordStatus();
}

export function closeDiscordCompanion(): void {
	discordPlace.set('wabi');
}

export function showDiscordConnection(): void {
	discordView.set('connection');
}

export function selectDiscordGuild(guildId: string): void {
	discordView.set('server');
	selectedDiscordGuildId.set(guildId);
	if (!browser) return;
	try {
		localStorage.setItem(SELECTED_GUILD_KEY, guildId);
	} catch {
		// A browser that keeps nothing for us only forgets which server was open.
	}
}

/** The words for a text key, read when it is used rather than when the module loads. */
function words(key: string): string {
	return get(_)(key);
}

/** One answer from the server, at a time: a second click does not start a second exchange. */
let loading: Promise<void> | null = null;

export async function loadDiscordStatus(): Promise<void> {
	if (loading) return loading;
	discordConnection.update((state) => ({ ...state, phase: state.status ? state.phase : 'loading', errorKey: null }));
	loading = (async () => {
		try {
			const status = await discordTransport().status();
			discordConnection.set({ phase: 'ready', status, errorKey: null, linking: false });
		} catch (error) {
			const key = error instanceof Error && error.message.startsWith('discord.') ? error.message : 'discord.error_failed';
			discordConnection.update((state) => ({ ...state, phase: 'error', errorKey: key, linking: false }));
		} finally {
			loading = null;
		}
	})();
	return loading;
}

/** Whether the return page has already told a tab in this browser what happened. */
let listening = false;

function listenForReturn(): void {
	if (listening || typeof BroadcastChannel === 'undefined') return;
	listening = true;
	const channel = new BroadcastChannel(RETURN_CHANNEL);
	channel.onmessage = (event: MessageEvent<{ linked?: unknown } | null>) => {
		if (event.data?.linked !== true) return;
		discordConnection.update((state) => ({ ...state, linking: false }));
		void loadDiscordStatus().then(() => toast(words('discord.linked_now')));
	};
	// The window lives as long as this tab does; nothing closes it on purpose.
}

/**
 * Send the person to Discord's own sign-in page, then wait for the answer in this tab. The
 * exchange itself happens on the server, so no code or token ever reaches the page.
 */
export async function connectDiscord(): Promise<void> {
	if (get(discordConnection).linking) return;
	const transport = discordTransport();
	discordConnection.update((state) => ({ ...state, linking: true, errorKey: null }));
	try {
		const start = await transport.start();
		if (transport.fixture) {
			await transport.complete?.();
		} else {
			listenForReturn();
			const opened = browser ? window.open(start.authorizeUrl, '_blank', 'noopener,noreferrer') : null;
			if (!opened) {
				// A window the browser refused: the same address opens as a page of its own, and
				// the person comes back to press "I finished" (`completeDiscordLink`).
				window.location.assign(start.authorizeUrl);
				return;
			}
		}
		await loadDiscordStatus();
		const status = get(discordConnection).status;
		if (status?.linked) {
			discordConnection.update((state) => ({ ...state, linking: false }));
			toast(words('discord.linked_now'));
		}
	} catch (error) {
		const key = error instanceof Error && error.message.startsWith('discord.') ? error.message : 'discord.error_failed';
		discordConnection.update((state) => ({ ...state, linking: false, errorKey: key }));
		toast(words(key), { tone: 'error' });
	}
}

/** After finishing in Discord's window: ask the server what it now knows. */
export async function completeDiscordLink(): Promise<void> {
	await loadDiscordStatus();
	discordConnection.update((state) => ({ ...state, linking: false }));
	const status = get(discordConnection).status;
	toast(words(status?.linked ? 'discord.linked_now' : 'discord.error_failed'), status?.linked ? {} : { tone: 'error' });
}

/** Forget this person's link. Only theirs: the server keeps one record per account. */
export async function disconnectDiscord(): Promise<void> {
	try {
		await discordTransport().unlink();
		await loadDiscordStatus();
		toast(words('discord.revoked'));
	} catch {
		discordConnection.update((state) => ({ ...state, errorKey: 'discord.error_failed' }));
		toast(words('discord.error_failed'), { tone: 'error' });
	}
}

/**
 * A return page may also land back on Wabi itself (`/?discord=linked`). This reads that
 * answer once, takes it out of the address bar and tells the person.
 */
export async function consumeDiscordReturn(): Promise<void> {
	if (!browser) return;
	const url = new URL(window.location.href);
	const result = url.searchParams.get('discord');
	if (!result) return;
	url.searchParams.delete('discord');
	window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
	await loadDiscordStatus();
	const status = get(discordConnection).status;
	if (result === 'linked' && status?.linked) toast(words('discord.linked_now'));
	else if (result !== 'linked') toast(words('discord.link_failed'), { tone: 'error' });
}

/** What the sidebar and the stage both need: the list, and whether the connection exists. */
export interface DiscordSnapshot {
	state: DiscordConnectionState;
	guilds: DiscordGuild[];
	selected: DiscordGuild | null;
}

export const discordSnapshot = derived(
	[discordConnection, discordGuilds, selectedDiscordGuild],
	([state, guilds, selected]): DiscordSnapshot => ({ state, guilds, selected })
);
