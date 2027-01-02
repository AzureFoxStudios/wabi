import { API_TIMEOUT_MS, RequestTimeoutError, type RequestWithTimeout } from './apiRequest';

/** Nobody refused anything: the answer got lost, or the server or something in front of it was too busy. */
export class RoomNotReachedError extends Error {
	constructor(message: string) { super(message); this.name = 'RoomNotReachedError'; }
}
/** The server itself said no, and why. */
export class RoomRefusedError extends Error {
	constructor(message: string, readonly status: number) { super(message); this.name = 'RoomRefusedError'; }
}
/** No answer came. Anything else is an answer, and asking again brings the same one. */
export const lineFailed = (error: unknown): boolean => error instanceof RequestTimeoutError || error instanceof RoomNotReachedError || error instanceof TypeError;
/** A no comes with 401, 403 or 404. 408 is a request that took too long to get there, and from 500 up it is the trouble of the server or of something in front of it. */
const hadTrouble = (status: number): boolean => status === 408 || status === 429 || status >= 500;

/** The answer has begun, but on a dead line its end may never come. */
export function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new RequestTimeoutError()), ms); })]).finally(() => clearTimeout(timer));
}

/** In-flight coordination only, never a cache of authorization. Server checks
 * remain authoritative for every operation, including after membership loss. */
export function createChannelMembership(deps: {
	server: () => string;
	token: () => string | null;
	fetch: (url: string, options: RequestWithTimeout) => Promise<Response>;
	access?: (channelId: string) => () => boolean;
	/** Another value on every connection: a join that hangs on a lost one is not waited for on the next. */
	line?: () => number;
}) {
	const pending = new Map<string, Promise<{ server: string; token: string }>>();
	function subject(token: string): string | null {
		try {
			const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
			return typeof payload.sub === 'string' ? payload.sub : null;
		} catch { return null; }
	}
	function current(server: string, token: string): string {
		const next = deps.token();
		// This comparison only cancels stale client work; it never authenticates
		// a JWT. Permit a same-account access-token refresh during the join.
		if (deps.server() !== server || !next ||
			(next !== token && (!subject(token) || subject(token) !== subject(next)))) {
			throw new Error('Session changed while opening the channel');
		}
		return next;
	}
	function ensure(channelId: string, timeoutMs = API_TIMEOUT_MS): Promise<{ server: string; token: string }> {
		let hasAccess: () => boolean;
		try { hasAccess = deps.access?.(channelId) ?? (() => true); }
		catch (error) { return Promise.reject(error); }
		const server = deps.server();
		const token = deps.token();
		if (!channelId || !token) return Promise.reject(new Error('Sign in to open this channel'));
		const key = JSON.stringify([server, token, channelId, deps.line?.() ?? 0]);
		const existing = pending.get(key);
		if (existing) return existing;
		const work = (async () => {
			const response = await deps.fetch(`${server}/api/channels/${encodeURIComponent(channelId)}/join`, {
				method: 'POST', headers: { Authorization: `Bearer ${token}` }, timeoutMs
			});
			const body = await inTime(response.json(), timeoutMs).catch((error: unknown) => {
				// Something that isn't JSON came whole. Anything else means that the end got lost.
				if (response.ok && !(error instanceof SyntaxError)) throw error;
				return null;
			});
			if (!response.ok) {
				const words = body?.error || `Cannot open channel (${response.status})`;
				// A server that ends a sign-in takes the token away here. With the token still there, only its renewal got lost.
				const renewalLost = response.status === 401 && Boolean(deps.token());
				if (renewalLost || hadTrouble(response.status)) throw new RoomNotReachedError(words);
				// Without words of its own it is something in front of the server that says no.
				throw body?.error ? new RoomRefusedError(words, response.status) : new Error(words);
			}
			if (body?.joined !== true || body?.channelId !== channelId) {
				throw new Error('Server did not confirm channel membership');
			}
			if (!hasAccess()) throw new Error('Group access changed while opening the channel');
			return { server, token: current(server, token) };
		})().finally(() => { pending.delete(key); });
		pending.set(key, work);
		return work;
	}
	/** When the joins of this channel that are under way have been answered, well or not. Joins nothing itself. */
	async function settled(channelId: string): Promise<void> {
		const here = [...pending].filter(([key]) => JSON.parse(key)[2] === channelId).map(([, work]) => work);
		await Promise.allSettled(here);
	}
	async function fetchChannel(channelId: string, url: string, options: RequestInit = {}): Promise<Response> {
		const hasAccess = deps.access?.(channelId) ?? (() => true);
		const session = await ensure(channelId);
		if (!hasAccess()) throw new Error('Group access changed while opening the channel');
		if (!url.startsWith(`${session.server}/api/`)) throw new Error('Channel request belongs to another server');
		const headers = new Headers(options.headers);
		headers.set('Authorization', `Bearer ${current(session.server, session.token)}`);
		const response = await deps.fetch(url, { ...options, headers });
		current(session.server, session.token);
		if (!hasAccess()) throw new Error('Group access changed during the request');
		return response;
	}
	return { ensure, settled, fetchChannel };
}
