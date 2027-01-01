export interface ApiRequestSession {
	generation: number;
	accountId: string | null;
	token: string | null;
}

export type RequestWithTimeout = RequestInit & {
	timeoutMs?: number;
	retries?: number;
	/** False where a 401 is about a password typed into this request: sending it again would
	 * count one mistake twice (docs/plans/2026-12-22-password-guessing.md). */
	refreshOn401?: boolean;
};

export class ApiRequestSessionChangedError extends Error {
	constructor() { super('Your session changed before the request completed.'); this.name = 'ApiRequestSessionChangedError'; }
}

/** The server may be there: the answer just did not come in time. So whatever was asked may have happened.
 * These words reach people who see an error as it came. */
export class RequestTimeoutError extends Error {
	/** `begun`: the answer had begun and broke off. What was asked has happened then, if its status says so. */
	constructor(readonly begun = false) { super('The server did not answer in time. Check your connection and try again.'); this.name = 'RequestTimeoutError'; }
}

export const API_TIMEOUT_MS = 15_000;
/** For the few requests somebody stands and waits for, like signing in: on one bar of signal the answer
 * can come after half a minute, and giving up before that only means asking again. */
export const PATIENT_TIMEOUT_MS = 60_000;
export const RETRY_DELAYS_MS = [600, 2000];
/** An answer that has begun may take as long as it needs. Without a single new byte for this long, the line is dead. */
export const SILENCE_MS = 60_000;

/** For a request that carries a file. The server lets it take as long as it needs while at least 256 KB
 * arrive every 30 seconds, and answers within five minutes after the last byte. This is what such a file
 * can take at the longest, so that only a connection that died without a word ends here. */
export function uploadTimeoutMs(bytes: number): number {
	return Math.min(2 ** 31 - 1, 360_000 + Math.ceil(bytes / 8));
}

/** Account identity is only a client-side retry fence, never authentication.
 * Token signatures and permissions remain entirely the server's responsibility. */
export function accountTokenSubject(token: string | null): string | null {
	try {
		if (!token) return null;
		const segments = token.split('.');
		if (segments.length !== 3) return null;
		const encoded = segments[1].replace(/-/g, '+').replace(/_/g, '/');
		const claims = JSON.parse(atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=')));
		return typeof claims.sub === 'string' && claims.sub.length > 0 ? claims.sub : null;
	} catch { return null; }
}

/** Preserve reverse-proxy prefixes and explicitly addressed background servers.
 * Never derive refresh ownership from the server selected after an await. */
export function apiRequestScope(url: string, base: string): { url: string; server: string | null; refreshablePath: boolean } {
	const capturedBase = new URL(base);
	const basePath = capturedBase.pathname.replace(/\/+$/, '');
	const destination = new URL(url, base.replace(/\/+$/, '') + '/');
	// A resource path (notably a Lore filename) may itself contain /api/.
	// Prefer the known exact base; the fallback handles explicit inactive servers.
	const api = destination.origin === capturedBase.origin && destination.pathname.startsWith(basePath + '/api/')
		? basePath.length : destination.pathname.lastIndexOf('/api/');
	const server = ['http:', 'https:'].includes(destination.protocol) && api >= 0
		? destination.origin + destination.pathname.slice(0, api) : null;
	const path = api >= 0 ? destination.pathname.slice(api).replace(/\/+$/, '') : '';
	return { url: destination.href, server, refreshablePath: path !== '/api/auth/login' && path !== '/api/auth/refresh' };
}

function aborted(signal: AbortSignal): unknown {
	return signal.reason ?? new DOMException('Request cancelled', 'AbortError');
}

/** Settle even when a fixture/transport ignores AbortSignal. A shared refresh
 * may continue for other callers, but this request cannot replay after abort. */
export async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) { void work.catch(() => {}); throw aborted(signal); }
	let remove = () => {};
	const cancellation = new Promise<never>((_, reject) => {
		const cancel = () => reject(aborted(signal));
		signal.addEventListener('abort', cancel, { once: true });
		remove = () => signal.removeEventListener('abort', cancel);
	});
	try { return await Promise.race([work, cancellation]); }
	finally { remove(); }
}

/** The time limit of a request ends when the answer begins. From there on, `json()` and `text()` give up once
 * nothing new has come for `silenceMs`. Whoever reads `body` piece by piece, like an AI's answer, sees the pauses there. */
function notSilentFor(silenceMs: number, response: Response, attempt: AbortController): Response {
	const whole = response.text.bind(response), copy = response.clone.bind(response);
	const text = async (): Promise<string> => {
		if (!response.body) return whole(); // nothing in it, or an engine that doesn't hand it over
		const reader = response.body.getReader(), decoder = new TextDecoder();
		let said = '', silence: ReturnType<typeof setTimeout> | undefined;
		try {
			while (true) {
				clearTimeout(silence);
				silence = setTimeout(() => attempt.abort(new RequestTimeoutError(true)), silenceMs);
				const { done, value } = await reader.read();
				if (done) return said + decoder.decode();
				said += decoder.decode(value, { stream: true });
			}
		} catch (error) {
			throw attempt.signal.aborted ? aborted(attempt.signal) : error; // engines name it differently
		} finally { clearTimeout(silence); }
	};
	return Object.assign(response, { text, json: async () => JSON.parse(await text()), clone: () => notSilentFor(silenceMs, copy(), attempt) });
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) { reject(aborted(signal)); return; }
		const cancel = () => { clearTimeout(timer); reject(aborted(signal)); };
		const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, ms);
		signal.addEventListener('abort', cancel, { once: true });
	});
}

/** One request owns its URL, credentials, cancellation and finite retry budget.
 * Only explicit network retries repeat uncertain transport failures. A 401 may
 * refresh a recognized account credential once; never substitute a bot/Lore
 * credential or credentials belonging to another account/server. */
export function createApiRequester(dependencies: {
	fetch: (url: string, options: RequestInit) => Promise<Response>;
	base: () => string;
	session: (server: string) => ApiRequestSession;
	refresh: (server: string) => Promise<boolean>;
	/** The key was given out by another server than the one this address belongs to. */
	isKeyOfAnotherServer?: (token: string, url: string) => boolean;
	onSessionCleared?: (listener: (server: string) => void) => () => void;
	retryDelays?: number[];
	silenceMs?: number;
}) {
	return async function request(url: string, options: RequestWithTimeout = {}): Promise<Response> {
		const { timeoutMs: requestedTimeout, retries: requestedRetries = 0, refreshOn401 = true, signal: external, ...init } = options;
		const timeoutMs = typeof requestedTimeout === 'number' && Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : API_TIMEOUT_MS;
		let retries = Number.isSafeInteger(requestedRetries) && requestedRetries > 0 ? requestedRetries : 0;
		const destination = apiRequestScope(url, dependencies.base());
		const headers = new Headers(init.headers);
		const authorization = headers.get('Authorization');
		const key = /^Bearer (.+)$/i.exec(authorization ?? '')?.[1];
		if (key && dependencies.isKeyOfAnotherServer?.(key, destination.url)) throw new ApiRequestSessionChangedError();
		const origin = authorization && destination.server ? dependencies.session(destination.server) : null;
		const subject = accountTokenSubject(origin?.token ?? null);
		const ownsCredential = Boolean(origin?.token && authorization === `Bearer ${origin.token}`);
		const replayable = !(typeof ReadableStream !== 'undefined' && init.body instanceof ReadableStream);
		let refreshed = false;
		let failures = 0;
		const lifetime = new AbortController();
		const cancel = () => lifetime.abort(external?.reason);
		if (external?.aborted) cancel(); else external?.addEventListener('abort', cancel, { once: true });
		const unsubscribe = origin && destination.server ? dependencies.onSessionCleared?.(server => {
			if (server === destination.server) lifetime.abort(new ApiRequestSessionChangedError());
		}) : undefined;
		const current = (allowRemovedCredential = false) => {
			if (!origin || !destination.server) return true;
			const next = dependencies.session(destination.server);
			return next.generation === origin.generation && next.accountId === origin.accountId &&
				(ownsCredential ? (allowRemovedCredential && next.token === null) || Boolean(next.token) && (subject === null ? next.token === origin.token : accountTokenSubject(next.token) === subject) : next.token === origin.token);
		};
		const check = (allowRemovedCredential = false) => {
			if (lifetime.signal.aborted) throw aborted(lifetime.signal);
			if (!current(allowRemovedCredential)) throw new ApiRequestSessionChangedError();
		};
		try {
			while (true) {
				check();
				const attempt = new AbortController();
				const retire = () => attempt.abort(lifetime.signal.reason);
				lifetime.signal.addEventListener('abort', retire, { once: true });
				const timeoutError = new RequestTimeoutError();
				const timeout = setTimeout(() => attempt.abort(timeoutError), timeoutMs);
				// Native composition also keeps caller cancellation connected to a
				// streaming response after headers have been returned. Older webviews
				// retain the explicit in-flight forwarding above.
				const signal = external && typeof AbortSignal.any === 'function' ? AbortSignal.any([attempt.signal, external]) : attempt.signal;
				let retry = false;
				try {
					const response = notSilentFor(dependencies.silenceMs ?? SILENCE_MS, await untilAborted(dependencies.fetch(destination.url, {
						...init, headers: new Headers(headers), credentials: init.credentials ?? 'include', signal,
					}), attempt.signal), attempt);
					check();
					if (attempt.signal.aborted) throw aborted(attempt.signal);
					if (!refreshOn401 || response.status !== 401 || !/\bjson\b/i.test(response.headers.get('Content-Type') ?? '') ||
						!destination.refreshablePath || !destination.server || !ownsCredential || refreshed || !replayable) return response;
					refreshed = true;
					// A sibling request may already have rotated the same account's
					// token. Use that result without burning a second refresh token.
					let next = dependencies.session(destination.server).token;
					if (next === origin!.token) {
						const accepted = await untilAborted(dependencies.refresh(destination.server), attempt.signal);
						// Real refresh denial removes expired credentials. Preserve the
						// original 401 for login recovery, but never a replacement account
						// or a new same-account generation. No retry follows this branch.
						check(!accepted);
						if (attempt.signal.aborted) throw aborted(attempt.signal);
						if (!accepted) return response;
						next = dependencies.session(destination.server).token;
					}
					check();
					if (!next || (subject !== null && accountTokenSubject(next) !== subject)) return response;
					headers.set('Authorization', `Bearer ${next}`);
					void response.body?.cancel().catch(() => {});
					// Auth retry consumes its single separate budget, never resets
					// configured network retries or recursively refreshes again.
				} catch (error) {
					check();
					if (attempt.signal.aborted) throw aborted(attempt.signal);
					if (error instanceof ApiRequestSessionChangedError || !replayable || retries === 0) throw error;
					retries--; failures++; retry = true;
				} finally {
					clearTimeout(timeout);
					lifetime.signal.removeEventListener('abort', retire);
				}
				if (retry) {
					const delays = dependencies.retryDelays ?? RETRY_DELAYS_MS;
					await delay(delays[Math.min(failures - 1, delays.length - 1)] ?? 0, lifetime.signal);
				}
			}
		} finally {
			external?.removeEventListener('abort', cancel);
			unsubscribe?.();
		}
	};
}
