/**
 * What Wabi knows about a person's own Discord account, and nothing more.
 *
 * The server (`core/crates/wabi-server/src/api/discord.rs`) asks Discord for two scopes,
 * `identify` and `guilds`, once, while the person finishes the sign-in in Discord's own
 * window. It keeps the name, the picture address and the server list Discord answered with,
 * and it keeps no Discord token afterwards. Messages, channels and calls never pass through
 * Wabi: see `docs/features/DISCORD_COMPANION.md`.
 */

/** One server the person is in. `id` is Discord's snowflake as a string; `permissions` its decimal bits. */
export interface DiscordGuild {
	id: string;
	name: string;
	iconUrl: string | null;
	owner: boolean;
	permissions: string | null;
}

/** The person's own Discord name: never another member's, and never a token. */
export interface DiscordAccount {
	id: string;
	username: string;
	/** Discord's display name when the account has one. */
	globalName: string | null;
	avatarUrl: string | null;
}

/** The answer to `GET /api/discord/status`, which is the only thing the app is told. */
export interface DiscordStatus {
	/** Client ID, client secret and redirect address are all set on this server. */
	configured: boolean;
	/** The exact address that has to be registered in the Discord application, or null. */
	redirectUri: string | null;
	linked: boolean;
	account: DiscordAccount | null;
	guilds: DiscordGuild[];
	/** RFC 3339, when the link was made. */
	linkedAt: string | null;
	scopes: string[];
}

/** Nothing has been asked yet, the answer is on its way, it arrived, or it did not. */
export type DiscordPhase = 'idle' | 'loading' | 'ready' | 'error';

export interface DiscordConnectionState {
	phase: DiscordPhase;
	status: DiscordStatus | null;
	/** A text key for the reason the last request failed. */
	errorKey: string | null;
	/** True while the browser is at Discord or the server is finishing the exchange. */
	linking: boolean;
}
