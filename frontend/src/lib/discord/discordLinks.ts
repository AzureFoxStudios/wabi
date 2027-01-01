/**
 * The only addresses Wabi sends somebody to for Discord, and the small readings of what the
 * server and Discord answered. Pure functions, no store and no network.
 *
 * - A Discord address is only ever built out of numbers that were checked (snowflakes), so a name
 *   can never turn into a link.
 * - A picture is only shown when it comes from Discord's own picture hosts.
 */

/** One server the person is in. `id` is Discord's number as text; `permissions` its bits, as text. */
export interface DiscordGuild {
	id: string;
	name: string;
	iconUrl: string | null;
	bannerUrl: string | null;
	owner: boolean;
	permissions: string | null;
	/** How many people were in it when the list was read. */
	members: number | null;
}

/** A channel the person keeps at hand: they pasted its link and named it. */
export interface DiscordPlaceLink {
	guildId: string;
	channelId: string;
	name: string;
}

export interface DiscordAccount {
	id: string;
	username: string;
	globalName: string | null;
	avatarUrl: string | null;
}

/** `GET /api/discord/status`: this account's own record, or that there is none. */
export interface DiscordStatus {
	/** Client ID, client secret and return address are all set on this server. */
	configured: boolean;
	redirectUri: string | null;
	linked: boolean;
	account: DiscordAccount | null;
	guilds: DiscordGuild[];
	places: DiscordPlaceLink[];
	/** RFC 3339: when the list was read. */
	linkedAt: string | null;
}

export const DISCORD_HOME = 'https://discord.com/channels/@me';
/** Where whoever runs a server makes its application. */
export const DISCORD_APPLICATIONS = 'https://discord.com/developers/applications';
/** Where Discord sends people back to, at the address this server is opened under. */
export const returnAddress = (server: string): string => `${server.replace(/\/+$/, '')}/api/discord/link/callback`;
/** The three settings of the server, ready to paste; the first two are filled in from Discord's page. */
export const discordSettings = (address: string): string =>
	['WABI_DISCORD_CLIENT_ID=', 'WABI_DISCORD_CLIENT_SECRET=', `WABI_DISCORD_REDIRECT_URI=${address}`].join('\n');
/** Not the longest a list may be, but the most the server takes (`MAX_PLACES` in `api/discord.rs`). */
export const MAX_PLACES = 200;
const PICTURE_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);

/** Discord's number for a server or a channel: digits only, up to 20 of them, and not zero. */
export function isSnowflake(value: unknown): value is string {
	return typeof value === 'string' && /^\d{1,20}$/.test(value) && !/^0+$/.test(value);
}

/** A server's own page at Discord, or one channel of it. Phones open it in the Discord app. */
export function discordLink(guildId: string, channelId?: string): string | null {
	if (!isSnowflake(guildId) || (channelId !== undefined && !isSnowflake(channelId))) return null;
	return `https://discord.com/channels/${guildId}${channelId ? `/${channelId}` : ''}`;
}

/** What "Copy Link" on a channel gives in Discord, or null. A link to a message counts as its channel. */
export function readChannelLink(text: string): { guildId: string; channelId: string } | null {
	const found = /^\s*(?:https:\/\/)?(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d{1,20})\/(\d{1,20})(?:\/\d{1,20})?\/?(?:[?#]\S*)?\s*$/i.exec(text);
	return found && isSnowflake(found[1]) && isSnowflake(found[2]) ? { guildId: found[1], channelId: found[2] } : null;
}

export function discordPicture(value: unknown): string | null {
	if (typeof value !== 'string' || !value || value.length > 2048) return null;
	try {
		const url = new URL(value);
		return url.protocol === 'https:' && !url.username && !url.password && PICTURE_HOSTS.has(url.host) ? url.href : null;
	} catch {
		return null;
	}
}

export type GuildRole = 'owner' | 'administrator' | 'manager' | 'member';

/** What the person may do there, from the bits Discord sent. It decides nothing; Discord does. */
export function guildRole(guild: Pick<DiscordGuild, 'owner' | 'permissions'>): GuildRole {
	if (guild.owner) return 'owner';
	const bits = /^\d{1,24}$/.test(guild.permissions ?? '') ? BigInt(guild.permissions!) : 0n;
	return bits & 8n ? 'administrator' : bits & 32n ? 'manager' : 'member';
}

/** One or two letters for a server without a picture. */
export function guildInitials(name: string): string {
	const letters = name.trim().split(/\s+/).slice(0, 2).map((word) => Array.from(word)[0] ?? '').join('');
	return letters.toLocaleUpperCase() || '?';
}

/** The person's own servers first, the rest by name. */
export function sortGuilds(guilds: readonly DiscordGuild[]): DiscordGuild[] {
	const names = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
	return [...guilds].sort((a, b) => Number(b.owner) - Number(a.owner) || names.compare(a.name, b.name) || a.id.localeCompare(b.id));
}

const text = (value: unknown, most: number): string | null => (typeof value === 'string' && value.trim() ? value.trim().slice(0, most) : null);
const rows = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter((row) => row && typeof row === 'object') : []);

/** An answer of the server, or a kept copy of one, as the page can use it. */
export function readStatus(body: unknown): DiscordStatus {
	const from = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
	const account = from.account as Record<string, unknown> | null | undefined;
	const username = text(account?.username, 64);
	return {
		configured: from.configured === true,
		redirectUri: text(from.redirectUri, 2048),
		linked: from.linked === true,
		account: account && isSnowflake(account.id) && username
			? { id: account.id, username, globalName: text(account.globalName, 100), avatarUrl: discordPicture(account.avatarUrl) }
			: null,
		guilds: sortGuilds(rows(from.guilds).flatMap((row) => {
			const name = text(row.name, 100);
			if (!isSnowflake(row.id) || !name) return [];
			return [{
				id: row.id,
				name,
				iconUrl: discordPicture(row.iconUrl),
				bannerUrl: discordPicture(row.bannerUrl),
				owner: row.owner === true,
				permissions: text(row.permissions, 24),
				members: Number.isSafeInteger(row.members) && (row.members as number) > 0 ? (row.members as number) : null
			}];
		})),
		places: rows(from.places).flatMap((row) => {
			const name = text(row.name, 100);
			return isSnowflake(row.guildId) && isSnowflake(row.channelId) && name ? [{ guildId: row.guildId, channelId: row.channelId, name }] : [];
		}),
		linkedAt: text(from.linkedAt, 64)
	};
}
