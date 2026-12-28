/**
 * The links this app holds, for each server and account apart. In memory only.
 *
 * While a server accepts plain addresses (`open`) nothing is signed: files load
 * from `/uploads/<name>?lk=0` as they always did. The first files shown after
 * start ask once how this server does it. A server that changes its mind says so
 * on the socket; an app that missed it finds out from the first refused file.
 *
 * Plain TypeScript on purpose: `mediaUrl` is used by code that runs without
 * Svelte, and the page is kept up to date by `uploadKeeper`, not by redrawing.
 */
import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
import { ensureFreshAccessToken, tryRefresh } from '$lib/api/authRefresh';
import * as serverUrl from '$lib/serverUrl';
import {
	batchNames, dropLongerThan, interpretSignResponse, isSmallUrl, isWaiting, linkEnd, markedPlainPath, needsRenewal, photoUrl, realUrl, smallUrl, uploadNameOf, waitingUrl,
	type LinkEntry, type LinkMode, type SignAnswer
} from './uploadLinks';

let active: string | null = null;
if (typeof window !== 'undefined') serverUrl.activeServerUrl?.subscribe((url) => { active = url; });

/**
 * The server in use, without a slash at the end. `getServerUrl` works it out from
 * storage and writes a line to the console each time; this is asked for every
 * address in the page.
 */
export function currentServer(): string {
	return (active ?? serverUrl.getServerUrl()).replace(/\/+$/, '');
}

export type LinkDeps = {
	fetch: (url: string, init: RequestInit) => Promise<Response>;
	token: (server: string) => string | null;
	/** Renew a sign-in that is about to run out. */
	fresh: (server: string) => Promise<unknown>;
	/** Get a new sign-in token whatever the old one says. */
	refresh: (server: string) => Promise<boolean>;
	now: () => number;
	/** How the server answers for a file now, without its bytes; 0 without an answer. */
	probe: (url: string) => Promise<number>;
	sleep: (ms: number) => Promise<unknown>;
};

const RETRY_MS = 20_000;
/** A server that says nothing for this long gets the plain address meanwhile. */
const PATIENCE_MS = 3_000;
/** How often a file is tried again when the server says "too many requests". */
const BUSY_TRIES = 30;
/** Two requests a file: at most eight a second. */
const ROW_PAUSE_MS = 250;
const REQUEST_TIMEOUT_MS = 20_000;

type Pending = { promise: Promise<void>; names: Set<string>; done: () => void };

type Account = {
	mode: LinkMode;
	/** The first question has been under way for too long. */
	impatient: boolean;
	renewBeforeSeconds: number;
	linkSeconds: number;
	links: Map<string, LinkEntry>;
	/** Names waiting for the next request, and those in one. */
	next: Pending | null;
	asking: Map<string, Promise<void>>;
	/** After a request that failed, not before this time. */
	notBefore: number;
	/** One new link for each link that was refused, whoever asks. */
	replaced: Map<string, Promise<string | null>>;
};

/** The account a token belongs to; links of two accounts never mix. */
function accountOf(token: string): string {
	try {
		const body = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
		return String(JSON.parse(atob(body + '='.repeat((4 - (body.length % 4)) % 4))).sub ?? token);
	} catch {
		return token;
	}
}

export function createUploadLinks(deps: LinkDeps) {
	const accounts = new Map<string, Account>();
	const jitter = Math.random() * 0.499;
	const listeners = new Set<() => void>();
	const tell = () => { for (const listener of listeners) listener(); };

	function account(server: string): Account | null {
		const token = deps.token(server);
		if (!token) return null;
		const key = JSON.stringify([server, accountOf(token)]);
		let found = accounts.get(key);
		if (!found) {
			found = { mode: 'unknown', impatient: false, renewBeforeSeconds: 0, linkSeconds: 0, links: new Map(), next: null, asking: new Map(), notBefore: 0, replaced: new Map() };
			accounts.set(key, found);
		}
		return found;
	}

	function held(at: Account, name: string): string | null {
		const entry = at.links.get(name);
		return entry && entry.expiresAt > deps.now() ? entry.path : null;
	}

	async function ask(server: string, at: Account, names: string[]): Promise<void> {
		const once = async (): Promise<SignAnswer> => {
			const token = deps.token(server);
			// Signed out, or signed in as somebody else, while this waited.
			if (!token || account(server) !== at) return { kind: 'failed' };
			const response = await deps.fetch(`${server}/api/upload/links`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
				body: JSON.stringify({ names }),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
			});
			return interpretSignResponse(response.status, await response.json().catch(() => null), deps.now());
		};
		let answer: SignAnswer = { kind: 'failed' };
		try {
			await deps.fresh(server);
			answer = await once();
			if (answer.kind === 'refresh') answer = (await deps.refresh(server)) ? await once() : { kind: 'failed' };
		} catch {
			// No network: what is on the screen stays, and it is tried again.
		}
		if (account(server) !== at) return;
		if (answer.kind === 'old') { at.mode = 'old'; return; }
		if (answer.kind !== 'links') { at.notBefore = deps.now() + RETRY_MS; return; }
		at.notBefore = 0;
		if (at.linkSeconds && answer.linkSeconds < at.linkSeconds) dropLongerThan(at.links, deps.now(), answer.linkSeconds);
		at.mode = answer.mode;
		at.linkSeconds = answer.linkSeconds;
		at.renewBeforeSeconds = answer.renewBeforeSeconds;
		for (const [name, entry] of answer.links) at.links.set(name, entry);
	}

	/**
	 * How the server answers for a file that did not load, one file at a time and
	 * with a pause after each, so that asking and loading again together stay below
	 * the server's limit of requests. "Too many" is waited out here, for everybody
	 * in the row.
	 */
	const rows = new Map<string, Promise<unknown>>();
	function inTurn(server: string, url: string): Promise<number> {
		const answer = (rows.get(server) ?? Promise.resolve()).then(async () => {
			for (let turn = 1; ; turn += 1) {
				const status = await deps.probe(url);
				if (status !== 429 || turn > BUSY_TRIES) return status;
				await deps.sleep(1_000 + Math.random() * 1_000);
			}
		});
		rows.set(server, answer.then(() => deps.sleep(ROW_PAUSE_MS)));
		return answer;
	}

	/** Whether a link for this file, or the first answer of its server, is on its way. */
	function waits(at: Account): boolean {
		return deps.now() >= at.notBefore && (at.mode === 'signed' || (at.mode === 'unknown' && !at.impatient));
	}

	/** Ask for links; everything asked for in one go travels in one request. */
	function request(server: string, at: Account, name: string): Promise<void> {
		const running = at.asking.get(name);
		if (running) return running;
		if (!at.next) {
			let done = () => {};
			const promise = new Promise<void>((resolve) => { done = resolve; });
			const next: Pending = { promise, names: new Set(), done };
			at.next = next;
			if (at.mode === 'unknown') void deps.sleep(PATIENCE_MS).then(() => {
				if (at.mode !== 'unknown' || at.impatient) return;
				at.impatient = true;
				tell();
			});
			queueMicrotask(async () => {
				at.next = null;
				await Promise.all(batchNames(next.names).map((names) => ask(server, at, names)));
				for (const asked of next.names) at.asking.delete(asked);
				next.done();
				tell();
			});
		}
		at.next.names.add(name);
		at.asking.set(name, at.next.promise);
		return at.next.promise;
	}

	/**
	 * The best address to show now, without waiting. Null while its link is on the
	 * way: then the browser must not be sent to ask for the file yet.
	 */
	function signedFor(server: string, path: string): string | null {
		const name = uploadNameOf(path);
		if (!name) return path;
		const at = account(server);
		if (!at) return markedPlainPath(name);
		if (at.mode === 'old') return path;
		if (at.mode === 'open') return markedPlainPath(name);
		const link = held(at, name);
		if (link) return link;
		if (deps.now() >= at.notBefore) void request(server, at, name);
		return waits(at) ? null : markedPlainPath(name);
	}

	/** An address that opens the file, waiting for a link if one is needed. */
	async function requestSigned(server: string, path: string): Promise<string> {
		const name = uploadNameOf(path);
		const at = name ? account(server) : null;
		if (name && at && (at.mode === 'unknown' || at.mode === 'signed') && !held(at, name)) await request(server, at, name);
		return signedFor(server, path) ?? markedPlainPath(name!);
	}

	/**
	 * A file did not load from `failed`. The address to try now, which can be the
	 * same one, or null when there is none: then the file itself is the problem. A
	 * link is replaced once, however many pictures used it.
	 */
	async function resignAfterError(server: string, failed: string): Promise<string | null> {
		const path = failed.startsWith('/') ? failed : failed.slice(server.length);
		const name = uploadNameOf(path);
		const at = name ? account(server) : null;
		if (!name || !at || at.mode === 'old') return null;
		// A browser does not say why a picture failed. Many files at once reach the
		// server's limit of requests: then the address is good and only has to wait.
		const entry = at.links.get(name);
		if (at.mode === 'open' || (entry?.path === path && entry.expiresAt > deps.now())) {
			const status = await inTurn(server, `${server}${path}`);
			if (account(server) !== at || status === 429 || status === 404 || status === 410) return null;
			// It opens now. Who asks counts how often: the bytes can be the problem.
			if (status >= 200 && status < 300) return path;
		}
		const key = `${name}|${linkEnd(path) ?? 'plain'}`;
		const known = at.replaced.get(key);
		if (known) return known;
		const answer = (async () => {
			const before = held(at, name);
			if (at.mode === 'signed' && before && before !== path) return before;
			at.links.delete(name);
			await request(server, at, name);
			if (at.notBefore > deps.now()) { at.replaced.delete(key); return null; }
			const after = signedFor(server, path);
			return after === null || after === path || (at.mode === 'open' && linkEnd(path) === null) ? null : after;
		})();
		at.replaced.set(key, answer);
		// "No other address" and a refused plain address hold for a while only.
		void answer.then((next) => { if (next === null || key.endsWith('|plain')) void deps.sleep(RETRY_MS).then(() => at.replaced.delete(key)); });
		return answer;
	}

	/** Whether an address in the page should be replaced by a newer one now. */
	function isStale(server: string, url: string): boolean {
		const at = account(server);
		const name = uploadNameOf(url.startsWith('/') ? url : url.slice(server.length));
		if (!at || !name || at.mode !== 'signed') return false;
		return linkEnd(url) === null || !photoUrl(url).endsWith(at.links.get(name)?.path ?? '\n');
	}

	/** Renew what is in use and due, and forget what ran out. */
	async function renew(server: string, inUse: Iterable<string>): Promise<void> {
		const at = account(server);
		if (!at || at.mode === 'open' || at.mode === 'old' || deps.now() < at.notBefore) return;
		const waits: Promise<void>[] = [];
		for (const name of new Set(inUse)) {
			const entry = at.links.get(name);
			if (!entry || needsRenewal(entry, deps.now(), at.renewBeforeSeconds, jitter)) waits.push(request(server, at, name));
		}
		await Promise.all(waits);
		for (const [name, entry] of at.links) if (entry.expiresAt <= deps.now()) at.links.delete(name);
	}

	/** Forget everything of one server: a sign-out, a new password, new settings. */
	function clear(server: string): void {
		for (const key of accounts.keys()) if (JSON.parse(key)[0] === server) accounts.delete(key);
		tell();
	}

	return {
		signedFor, requestSigned, resignAfterError, isStale, renew, clear,
		mode: (server: string): LinkMode => account(server)?.mode ?? 'unknown',
		onChange(listener: () => void): () => void {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		}
	};
}

export type UploadLinks = ReturnType<typeof createUploadLinks>;

export const uploadLinks: UploadLinks = createUploadLinks({
	fetch: (url, init) => fetch(url, init),
	token: (server) => getAuthToken(server),
	fresh: (server) => ensureFreshAccessToken(server),
	refresh: (server) => tryRefresh(server),
	now: () => Date.now(),
	probe: (url) => fetch(url, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).then((response) => response.status, () => 0),
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
});

onAuthSessionCleared((server) => uploadLinks.clear(server));

export function clearUploadLinks(server: string): void {
	uploadLinks.clear(server.replace(/\/+$/, ''));
}

/** The server an absolute address belongs to, if this app is signed in there. */
export function serverOf(url: string): string | null {
	const current = currentServer();
	if (current && url.startsWith(`${current}/uploads/`)) return current;
	const other = /^(https?:\/\/.+?)\/uploads\//i.exec(url)?.[1];
	return other && getAuthToken(other) ? other : null;
}

/**
 * The address to show for a file address: signed or marked for a server this app
 * knows, everything else as it is. While a link is on its way it is an empty
 * picture, which only the page's keeper replaces: code that loads or opens a file
 * itself asks `signedUploadUrl`. Never store or send the result.
 */
export function signUploadUrl(address: string): string {
	const url = realUrl(address);
	if (isSmallUrl(url)) return smallUrl(signUploadUrl(photoUrl(url)));
	const server = serverOf(url);
	if (!server) return url;
	const path = plainUploadPart(url, server);
	const shown = uploadLinks.signedFor(server, path);
	return shown === null ? waitingUrl(`${server}${path}`) : `${server}${shown}`;
}

/**
 * The address to show for one that is kept as data: a file of a server gets what
 * it needs, everything else (bundled pictures, other sites, data:) stays as it is.
 */
export function shownUrl(url: string): string;
export function shownUrl(url: string | null | undefined): string | undefined;
export function shownUrl(url: string | null | undefined): string | undefined {
	if (!url) return url === '' ? '' : undefined;
	return signUploadUrl(url.startsWith('/uploads/') ? `${currentServer()}${url}` : url);
}

/** As `signUploadUrl`, but it waits for a link. For code that loads the bytes itself. */
export async function signedUploadUrl(address: string): Promise<string> {
	const url = realUrl(address);
	if (isSmallUrl(url)) return smallUrl(await signedUploadUrl(photoUrl(url)));
	const server = serverOf(url);
	return server ? `${server}${await uploadLinks.requestSigned(server, plainUploadPart(url, server))}` : url;
}

/** The address to try after `url` did not load, or null. It can be the same one. */
export async function replacementUrl(address: string): Promise<string | null> {
	if (isWaiting(address)) return signedUploadUrl(address);
	if (isSmallUrl(address)) {
		const next = await replacementUrl(photoUrl(address));
		return next === null ? null : smallUrl(next);
	}
	const url = address;
	const server = serverOf(url);
	const next = server ? await uploadLinks.resignAfterError(server, url) : null;
	return next === null ? null : `${server}${next}`;
}

function plainUploadPart(url: string, server: string): string {
	const path = url.slice(server.length);
	const name = uploadNameOf(path);
	// Another query (`?v=2`) belongs to somebody else: left alone.
	return name && /^[^?#]*(\?(lk=0|lk=1&[^#]*))?(#.*)?$/.test(path) ? path.replace(/[?#].*$/, '') : path;
}
