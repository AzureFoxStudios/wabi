/**
 * The only addresses Wabi sends somebody to for Discord, and the small readings of what
 * Discord answered. Pure functions: no store, no network, so they can be tested alone
 * (`discordLinks.test.ts`).
 *
 * Two rules hold here:
 * - Wabi never builds a Discord address out of anything but a server ID it checked is a
 *   Discord snowflake, so a name can never turn into a link.
 * - A picture address is only used when Discord's own image hosts gave it. Anything else is
 *   shown as the server's initial instead.
 */

import type { DiscordGuild, DiscordStatus } from './discordTypes';

// Whose types these are is `discordTypes.ts`; they are re-exported here because this is the
// module that reads them (`guildRole`, `sortGuilds`, `pickSelectedGuild`, `normalizeDiscordStatus`).
export type { DiscordGuild, DiscordStatus } from './discordTypes';

/** The two scopes the link asks for, and the only ones the server stores. */
export const DISCORD_SCOPES = ['identify', 'guilds'] as const;

/** Discord's own web app, where every other door leads. */
export const DISCORD_WEB_HOME = 'https://discord.com/channels/@me';

/** What Discord's terms and manuals describe as its official entry point. */
const DISCORD_WEB = 'https://discord.com/channels/';

/** Discord's image hosts. Nothing else may put a picture in this workspace. */
const DISCORD_IMAGE_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);

/** Permission bits Discord lists in a guild object (a decimal string). */
const ADMINISTRATOR = 8n;
const MANAGE_GUILD = 32n;

/** A Discord snowflake: digits only, up to 20 of them, and not zero. */
export function isSnowflake(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= 20 && /^[0-9]+$/.test(value) && !/^0+$/.test(value);
}

/**
 * A server's own page in Discord's web app. `null` when the ID is not a snowflake, so a
 * broken answer leaves a plain card instead of a link somewhere else.
 */
export function guildWebLink(guildId: string | null | undefined): string | null {
	return isSnowflake(guildId) ? `${DISCORD_WEB}${guildId}` : null;
}

/** The person's own Discord home, for the server list's "open Discord" row. */
export function discordWebHome(): string {
	return DISCORD_WEB_HOME;
}

/** A picture address only when Discord's image hosts produced it; otherwise `null`. */
export function safeDiscordImageUrl(value: unknown): string | null {
	if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return null;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return null;
	}
	if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
	return DISCORD_IMAGE_HOSTS.has(url.hostname) ? url.href : null;
}

/** The permissions Discord sent, as bits. Unreadable or missing means "no bit known". */
export function permissionBits(permissions: string | null | undefined): bigint {
	if (typeof permissions !== 'string' || !/^[0-9]{1,24}$/.test(permissions)) return 0n;
	try {
		return BigInt(permissions);
	} catch {
		return 0n;
	}
}

export type GuildRole = 'owner' | 'administrator' | 'manager' | 'member';

/**
 * What this person may do in that server, in words. It comes from the permissions Discord
 * returned for this account, and it decides nothing: Discord itself still refuses or allows
 * every action.
 */
export function guildRole(guild: Pick<DiscordGuild, 'owner' | 'permissions'>): GuildRole {
	if (guild.owner) return 'owner';
	const bits = permissionBits(guild.permissions);
	if ((bits & ADMINISTRATOR) === ADMINISTRATOR) return 'administrator';
	if ((bits & MANAGE_GUILD) === MANAGE_GUILD) return 'manager';
	return 'member';
}

/** One or two letters for a server with no picture: the first letters of its first two words. */
export function guildInitials(name: string): string {
	const words = name
		.trim()
		.split(/\s+/)
		.filter(Boolean)
		.slice(0, 2);
	const letters = words.map((word) => Array.from(word)[0] ?? '').join('');
	return letters ? letters.toLocaleUpperCase() : '?';
}

/** By name, in the reader's own collation, with the servers this person runs first. */
export function sortGuilds(guilds: readonly DiscordGuild[], collator?: Intl.Collator): DiscordGuild[] {
	const compare = collator ?? new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
	return [...guilds].sort((a, b) => {
		const rank = (guild: DiscordGuild) => (guild.owner ? 0 : guildRole(guild) === 'administrator' ? 1 : 2);
		const byRank = rank(a) - rank(b);
		return byRank !== 0 ? byRank : compare.compare(a.name, b.name) || a.id.localeCompare(b.id);
	});
}

/** The server whose page is open, or the first one when the remembered one is gone. */
export function pickSelectedGuild(
	guilds: readonly DiscordGuild[],
	rememberedId: string | null | undefined
): DiscordGuild | null {
	if (guilds.length === 0) return null;
	return guilds.find((guild) => guild.id === rememberedId) ?? guilds[0];
}

/** Keeps an answer usable even when an older or a stranger server sends less than the shape. */
export function normalizeDiscordStatus(body: Partial<DiscordStatus> | null): DiscordStatus {
	const guilds = Array.isArray(body?.guilds)
		? sortGuilds(
				body!.guilds
					.filter((guild) => guild && isSnowflake(guild.id) && typeof guild.name === 'string' && guild.name.trim().length > 0)
					.map((guild) => ({
						id: guild.id,
						name: guild.name.trim().slice(0, 100),
						iconUrl: typeof guild.iconUrl === 'string' ? guild.iconUrl : null,
						owner: guild.owner === true,
						permissions: typeof guild.permissions === 'string' ? guild.permissions : null
					}))
			)
		: [];
	return {
		configured: body?.configured === true,
		redirectUri: typeof body?.redirectUri === 'string' ? body.redirectUri : null,
		linked: body?.linked === true,
		account: body?.account && typeof body.account.id === 'string' ? body.account : null,
		guilds,
		linkedAt: typeof body?.linkedAt === 'string' ? body.linkedAt : null,
		scopes: Array.isArray(body?.scopes) ? body.scopes.filter((scope): scope is string => typeof scope === 'string') : []
	};
}
