/**
 * The three calls the Discord companion makes, and a stand-in for all three when Wabi runs
 * without a server (`dev:mock`, and the fixture used for the checks in
 * `docs/testing/DISCORD_COMPANION_2026-12-31.md`).
 *
 * The stand-in is not a second product: it answers the same shape, so the screens, the
 * states and the way back are the real ones. It never signs in anywhere and it is only
 * reachable in a development build.
 */
import { browser } from '$app/environment';
import { fetchWithTimeout } from '$lib/api/utils';
import { getApiBase } from '$lib/api/utils';
import { getAuthToken } from '$lib/authSession';
import { isLocalMockMode } from '$lib/localMockSocket';
import { normalizeDiscordStatus, sortGuilds, type DiscordStatus } from './discordLinks';

export interface DiscordStart {
	/** Discord's own sign-in page. Opened in a window of its own. */
	authorizeUrl: string;
	/** How long the person has to finish there, in seconds. */
	expiresIn: number;
}

export interface DiscordTransport {
	readonly fixture: boolean;
	status(): Promise<DiscordStatus>;
	start(): Promise<DiscordStart>;
	unlink(): Promise<void>;
	/** Fixture only: the stand-in finishes its round trip by itself. */
	complete?(): Promise<void>;
}

/** True in a development build with no server behind the page. */
export function isDiscordFixtureMode(): boolean {
	return browser && isLocalMockMode();
}

function endpoint(path: string): string {
	return `${getApiBase()}/api/discord${path}`;
}

function authHeaders(): Record<string, string> {
	const token = getAuthToken();
	return token ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };
}

async function failureKey(response: Response): Promise<string> {
	if (response.status === 401) return 'discord.error_sign_in';
	if (response.status === 404) return 'discord.error_not_configured';
	if (response.status === 429) return 'discord.error_busy';
	return 'discord.error_failed';
}

const live: DiscordTransport = {
	fixture: false,
	async status() {
		const response = await fetchWithTimeout(endpoint('/status'), { headers: authHeaders(), timeoutMs: 15_000 });
		if (!response.ok) throw new Error(await failureKey(response));
		const body = (await response.json()) as Partial<DiscordStatus> | null;
		return normalizeDiscordStatus(body);
	},
	async start() {
		const response = await fetchWithTimeout(endpoint('/link/start'), {
			method: 'POST',
			// The server's one answer carries the cookie that ties the return to this browser.
			credentials: 'include',
			headers: authHeaders(),
			timeoutMs: 20_000
		});
		if (!response.ok) throw new Error(await failureKey(response));
		const body = (await response.json()) as { authorizeUrl?: unknown; expiresIn?: unknown } | null;
		const authorizeUrl = typeof body?.authorizeUrl === 'string' ? body.authorizeUrl : '';
		// Only Discord's own sign-in page is ever opened, whatever the answer says.
		if (!/^https:\/\/(?:discord\.com|canary\.discord\.com|ptb\.discord\.com)\/oauth2\/authorize\?/.test(authorizeUrl)) {
			throw new Error('discord.error_failed');
		}
		return { authorizeUrl, expiresIn: typeof body?.expiresIn === 'number' ? body.expiresIn : 600 };
	},
	async unlink() {
		const response = await fetchWithTimeout(endpoint('/unlink'), { method: 'POST', headers: authHeaders(), timeoutMs: 15_000 });
		if (!response.ok) throw new Error(await failureKey(response));
	}
};

/* ------------------------------------------------------------------ fixture */

const FIXTURE_GUILDS: DiscordStatus['guilds'] = sortGuilds([
	{ id: '1047291038472619000', name: 'AI Game Jam', iconUrl: null, owner: false, permissions: '104324673' },
	{ id: '1047291038472619001', name: 'Friends', iconUrl: null, owner: true, permissions: '32' },
	{ id: '1047291038472619002', name: 'Redot Dev', iconUrl: null, owner: false, permissions: '0' }
]);

let fixtureLinked = false;

const fixture: DiscordTransport = {
	fixture: true,
	async status() {
		return {
			configured: true,
			redirectUri: 'http://localhost:3001/api/discord/link/callback',
			linked: fixtureLinked,
			account: fixtureLinked ? { id: '1047291038472619999', username: 'mira', globalName: 'Mira', avatarUrl: null } : null,
			guilds: fixtureLinked ? FIXTURE_GUILDS : [],
			linkedAt: fixtureLinked ? new Date().toISOString() : null,
			scopes: fixtureLinked ? ['identify', 'guilds'] : []
		};
	},
	async start() {
		// The real one waits for a person to finish in Discord's window. Here the round trip
		// is one short pause, so the "finishing" state is seen rather than skipped.
		await new Promise((resolve) => setTimeout(resolve, 900));
		return { authorizeUrl: 'https://discord.com/oauth2/authorize?client_id=fixture&scope=identify%20guilds', expiresIn: 600 };
	},
	async unlink() {
		fixtureLinked = false;
	},
	async complete() {
		await new Promise((resolve) => setTimeout(resolve, 600));
		fixtureLinked = true;
	}
};

let override: DiscordTransport | null = null;

/** A stand-in installed by a check (`discordCompanion.test.ts`); never set by the app. */
export function __setDiscordTransportForTests(transport: DiscordTransport | null): void {
	override = transport;
}

export function discordTransport(): DiscordTransport {
	return override ?? (isDiscordFixtureMode() ? fixture : live);
}
