/** The five calls to this server's Discord routes (`core/crates/wabi-server/src/api/discord.rs`). */
import { fetchWithTimeout, getApiBase } from '$lib/api/utils';
import { getAuthToken } from '$lib/authSession';
import { readStatus, type DiscordPlaceLink, type DiscordStatus } from './discordLinks';

export interface DiscordStart {
	ticket: string;
	proof: string;
	/** Discord's own sign-in page. */
	authorizeUrl: string;
	/** Seconds until the ticket is worth nothing. */
	expiresIn: number;
}

/** Why a call came to nothing; the last part of a text key, `discord.error_…`. */
export type DiscordTrouble = 'no_answer' | 'sign_in' | 'not_set_up' | 'busy' | 'gone' | 'refused' | 'trouble' | 'wrong_code' | 'not_yet' | 'server_file' | 'place';

/** One change, never the whole list: another device may have changed that meanwhile. `remove` is a channel's id. */
export type PlaceChange = { add: DiscordPlaceLink } | { remove: string };

export class DiscordError extends Error {
	constructor(readonly trouble: DiscordTrouble) {
		super(trouble);
	}
}

async function call(path: string, method = 'GET', body?: unknown, by: Partial<Record<number, DiscordTrouble>> = {}): Promise<unknown> {
	const token = getAuthToken();
	let answer: Response;
	try {
		answer = await fetchWithTimeout(`${getApiBase()}/api/discord${path}`, {
			method,
			headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
			body: body === undefined ? undefined : JSON.stringify(body),
			timeoutMs: 30_000
		});
	} catch {
		throw new DiscordError('no_answer');
	}
	if (!answer.ok) {
		// An answer nobody reads to its end keeps its connection, and a browser has six for a server.
		void answer.body?.cancel().catch(() => {});
		throw new DiscordError(by[answer.status] ?? ({ 401: 'sign_in', 403: 'sign_in', 404: 'not_set_up', 429: 'busy', 500: 'server_file' } as Record<number, DiscordTrouble>)[answer.status] ?? 'no_answer');
	}
	return answer.json().catch(() => { throw new DiscordError('no_answer'); });
}

/** Only Discord's own sign-in page is ever opened, whatever a server answers. */
export function safeAuthorizeUrl(value: unknown): string | null {
	try {
		const url = new URL(String(value));
		return url.origin === 'https://discord.com' && url.pathname === '/oauth2/authorize' && !url.username ? url.href : null;
	} catch {
		return null;
	}
}

export const discordApi = {
	status: async (): Promise<DiscordStatus> => readStatus(await call('/status')),
	async start(): Promise<DiscordStart> {
		const from = (await call('/link/start', 'POST')) as Partial<DiscordStart>;
		const authorizeUrl = safeAuthorizeUrl(from.authorizeUrl);
		if (!authorizeUrl || typeof from.ticket !== 'string' || typeof from.proof !== 'string') throw new DiscordError('no_answer');
		return { authorizeUrl, ticket: from.ticket, proof: from.proof, expiresIn: Number(from.expiresIn) || 600 };
	},
	complete: async (ticket: string, proof: string, code: string): Promise<DiscordStatus> =>
		readStatus(await call('/link/complete', 'POST', { ticket, proof, code }, { 400: 'wrong_code', 404: 'gone', 409: 'not_yet' })),
	places: async (change: PlaceChange): Promise<DiscordStatus> => readStatus(await call('/places', 'PUT', change, { 400: 'place', 404: 'gone' })),
	unlink: async (): Promise<DiscordStatus> => readStatus(await call('/unlink', 'POST'))
};
export type DiscordApi = typeof discordApi;
