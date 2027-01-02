/**
 * The session of a window opened from the main one (/detached). It holds an access token lent by
 * the main window and nothing that could renew it. A browser that remembers the sign-in is the
 * exception: its tabs already share the session and take turns renewing it, so such a pop-up is an
 * ordinary tab and keeps working after the first one is closed.
 */
import { get, writable } from 'svelte/store';
import { borrowSessionFrom, dropCopiedRefreshTokens, RENEWAL_PATIENCE_MS, tryRefresh } from './api/authRefresh';
import { accountTokenSubject } from './apiRequest';
import { installAuthKeepAlive } from './authKeepAlive';
import { getAuthToken, getRememberedWebAuthPair, onAuthSessionCleared, setAuthToken, setTemporaryGuestSession } from './authSession';
import { getServerUrl, normalizeServerUrl } from './serverUrl';
import type { NativeExportInput } from './workspaces/fileExportCore';
import type { WindowDrafts } from './windowing/windowDrafts';
import { isDesktopTauri } from './tauri-platform';
import { isDetachedWindow } from './windowing/ownWindow';
import { closeSelf, connectToMain, tokenMark, type MainLink, type ToWindow } from './windowing/windowLink';

/** Why this window stopped: the sign-in ended, the main window moved to another server, or it is gone. */
type Ending = 'signed_out' | 'other_server' | 'unreachable';
export const detachedEnded = writable<null | Ending>(null);
/** The first reason stays on screen; only "did not answer" gives way to a better one. */
const stopFor = (why: Ending): void => detachedEnded.update((now) => (now === null || now === 'unreachable' ? why : now));

/** The main window may be renewing or reloading, so ask again until then. */
const ANSWER_MS = RENEWAL_PATIENCE_MS + 2_000;
const ASK_AGAIN_MS = 3_000;

let link: MainLink | null = null;
let requests = 0;
const waiting = new Map<number, (message: Extract<ToWindow, { type: 'token' }>) => void>();
/** Saves the main window was asked for. Each hears first that it is on it, then what came of it. */
const saves = new Map<number, (message: Extract<ToWindow, { type: 'saving' | 'saved' }>) => void>();
/**
 * Whose window this is, from the token it started with; undefined until it has one. The main window
 * can change accounts without this one hearing of it, and then lends the new account's token.
 */
let account: string | null | undefined;
function belongsHere(token: string): boolean {
	const subject = accountTokenSubject(token);
	if (account === undefined) account = subject;
	return account === subject;
}

export { isDetachedWindow };

function askMain(server: string, refused: string | null): Promise<string | null> {
	const line = link;
	if (!line || get(detachedEnded)) return Promise.resolve(null);
	const request = ++requests;
	return new Promise((resolve) => {
		const finish = (token: string | null): void => {
			clearInterval(again);
			clearTimeout(late);
			waiting.delete(request);
			resolve(token);
		};
		const give = (): void => {
			stopFor('unreachable');
			finish(null);
		};
		const ask = (): void => { if (!line.send({ type: 'token', id: line.id, request, server, refused: tokenMark(refused) })) give(); };
		const again = setInterval(ask, ASK_AGAIN_MS);
		const late = setTimeout(give, ANSWER_MS);
		waiting.set(request, (message) => {
			if (message.token && !belongsHere(message.token)) {
				endSession(server);
				return finish(null);
			}
			if (message.guest) setTemporaryGuestSession(true, server);
			if (message.ended) endSession(server);
			finish(message.token);
		});
		ask();
	});
}

/**
 * The app's save window, asked for by the main window: this one may not (own_page.rs). Resolves with
 * the app's own answer. Rejects when the app refused or the main window is not there; it says at
 * once that it is on it, and after that the person has all the time they want.
 */
export function saveThroughMain(input: NativeExportInput): Promise<unknown> {
	const line = link;
	if (!line || get(detachedEnded)) return Promise.reject(new Error('No main window'));
	const request = ++requests;
	return new Promise((resolve, reject) => {
		const fail = (): void => {
			saves.delete(request);
			reject(new Error('Not saved'));
		};
		const late = setTimeout(fail, ANSWER_MS);
		saves.set(request, (message) => {
			clearTimeout(late);
			if (message.type === 'saving') return;
			if (message.result === null) return fail();
			saves.delete(request);
			resolve(message.result);
		});
		if (!line.send({ type: 'save', id: line.id, request, input })) {
			clearTimeout(late);
			fail();
		}
	});
}

/** Set by the page: what is typed here, and how to close without asking about it. */
let page: { typed: () => WindowDrafts | null; close: () => Promise<void> } | null = null;
export function holdDrafts(from: NonNullable<typeof page>): () => void {
	page = from;
	return () => { if (page === from) page = null; };
}

/** Why what is typed here could not go to the main window, so that this one stayed open. */
export const draftsKept = writable<null | Extract<ToWindow, { type: 'kept' }>['why']>(null);

/** The main window has this panel now. What is typed goes there first; then it says close again. */
function closeForMain(line: MainLink, taken: boolean): void {
	draftsKept.set(null);
	const drafts = taken ? null : page?.typed();
	if (drafts) line.send({ type: 'drafts', id: line.id, drafts });
	else void (page?.close ?? closeSelf)();
}

function endSession(server: string): void {
	// This window's own copy only: what the browser or the system remembers belongs to the main window.
	setAuthToken(null, server);
	stopFor('signed_out');
}

/** Tell the main window how large this one is, so that it opens like that again. The desktop says itself where it stands. */
function sayPlace(line: MainLink): void {
	// Filling the screen is no size to open in again.
	if (window.innerWidth >= window.screen.availWidth - 20) return;
	const place = { width: window.innerWidth, height: window.innerHeight };
	line.send({ type: 'place', id: line.id, place: isDesktopTauri() ? place : { ...place, x: window.screenX, y: window.screenY } });
}

/** Over for good: the main window forgets this one, and nothing here renews or borrows a token again. */
function whenEnded(line: MainLink): void {
	let over = false;
	detachedEnded.subscribe((why) => {
		if (!why || over) return;
		over = true;
		line.send({ type: 'bye', id: line.id });
		borrowSessionFrom(askMain);
	});
}

/**
 * Before anything connects: get the line to the main window, say which panel this is, borrow a token.
 *
 * Without that line (the address was typed, or the main window is gone) this may be a tab the app
 * already uses, so nothing it has stored is touched. It works only with a remembered sign-in.
 */
export async function startDetachedSession(server: string, panelId: string): Promise<void> {
	const base = normalizeServerUrl(server) || getServerUrl();
	const elsewhere = (): boolean => {
		const moved = normalizeServerUrl(getServerUrl()) !== base;
		if (moved) stopFor('other_server');
		return moved;
	};
	const hello = (): void => {
		if (link && !get(detachedEnded)) link.send({ type: 'hello', id: link.id, panelId, server: base, ...(account === undefined ? {} : { account }) });
	};
	link = await connectToMain((message) => {
		if (message.type === 'token') waiting.get(message.request)?.(message);
		else if (message.type === 'saving' || message.type === 'saved') saves.get(message.request)?.(message);
		else if (message.type === 'close') { if (link) closeForMain(link, message.taken === true); }
		else if (message.type === 'kept') draftsKept.set(message.why);
		else if (message.type === 'elsewhere') stopFor('other_server');
		else if (normalizeServerUrl(message.server) === base) endSession(base);
	}, hello);
	// Signed out in another window: a notice of the same sign-in clears it here too (notes/scope.ts).
	onAuthSessionCleared((cleared) => { if (normalizeServerUrl(cleared) === base) endSession(base); });
	const remembered = Boolean(getRememberedWebAuthPair(base));
	if (!link) {
		if (!elsewhere() && !remembered) stopFor('unreachable');
		return;
	}
	const line = link;
	dropCopiedRefreshTokens(remembered ? base : undefined);
	whenEnded(line);
	window.addEventListener('pagehide', () => {
		sayPlace(line);
		line.send({ type: 'bye', id: line.id });
	});
	// Nothing tells a page that its window was moved. Whoever moved it goes on somewhere else after that.
	window.addEventListener('blur', () => sayPlace(line));
	let resized: ReturnType<typeof setTimeout> | undefined;
	window.addEventListener('resize', () => {
		clearTimeout(resized);
		resized = setTimeout(() => sayPlace(line), 250);
	});
	// Center stage is in the main window, so what opens there is passed on.
	window.addEventListener('wabi:navigate', (event) => {
		const { view, channelId, scopeId, noteId } = (event as CustomEvent<{ view?: string; channelId?: string; scopeId?: string; noteId?: string }>).detail ?? {};
		if (view) line.send({ type: 'navigate', id: line.id, detail: { view, channelId, scopeId, noteId } });
	});
	if (elsewhere()) return;
	const held = getAuthToken(base);
	if (held) account = accountTokenSubject(held);
	hello();
	if (remembered) return;
	borrowSessionFrom(askMain);
	if (!held) await tryRefresh(base);
}

/** Keep this window's own sign-in fresh, and no other, until the window stops. */
export function keepDetachedSessionAlive(server: string): void {
	const stop = installAuthKeepAlive(undefined, normalizeServerUrl(server) || getServerUrl());
	detachedEnded.subscribe((why) => { if (why) stop(); });
}

/** Put this panel back beside the page; the main window closes this one. */
export function returnToMain(): void {
	if (link) sayPlace(link);
	if (!link || !link.send({ type: 'dock', id: link.id })) stopFor('unreachable');
}
