/**
 * The session of a window opened from the main one (/detached). It holds an access token lent by
 * the main window and nothing that could renew it. A browser that remembers the sign-in is the
 * exception: its tabs already share the session and take turns renewing it, so such a pop-up is an
 * ordinary tab and keeps working after the first one is closed.
 */
import { writable } from 'svelte/store';
import { borrowSessionFrom, tryRefresh } from './api/authRefresh';
import { getAuthToken, getRememberedWebAuthPair, setAuthToken, setTemporaryGuestSession } from './authSession';
import { getServerUrl, normalizeServerUrl } from './serverUrl';
import { closeSelf, connectToMain, tokenMark, type MainLink, type ToWindow } from './windowing/windowLink';

/** Why this window stopped: the sign-in ended, the main window moved to another server, or it is gone. */
export const detachedEnded = writable<null | 'signed_out' | 'other_server' | 'unreachable'>(null);

/** The main window may be renewing (15 s at most) or reloading, so ask again until then. */
const ANSWER_MS = 17_000;
const ASK_AGAIN_MS = 3_000;

let link: MainLink | null = null;
let requests = 0;
const waiting = new Map<number, (message: Extract<ToWindow, { type: 'token' }>) => void>();

export function isDetachedWindow(): boolean {
	return typeof window !== 'undefined' && window.location?.pathname === '/detached';
}

function askMain(server: string, refused: string | null): Promise<string | null> {
	const line = link;
	if (!line) return Promise.resolve(null);
	const request = ++requests;
	return new Promise((resolve) => {
		const finish = (token: string | null): void => {
			clearInterval(again);
			clearTimeout(late);
			waiting.delete(request);
			resolve(token);
		};
		const give = (): void => {
			detachedEnded.set('unreachable');
			finish(null);
		};
		const ask = (): void => { if (!line.send({ type: 'token', id: line.id, request, server, refused: tokenMark(refused) })) give(); };
		const again = setInterval(ask, ASK_AGAIN_MS);
		const late = setTimeout(give, ANSWER_MS);
		waiting.set(request, (message) => {
			if (message.guest) setTemporaryGuestSession(true, server);
			if (message.ended) endSession(server);
			finish(message.token);
		});
		ask();
	});
}

function endSession(server: string): void {
	// This window's own copy only: what the browser or the system remembers belongs to the main window.
	setAuthToken(null, server);
	detachedEnded.set('signed_out');
}

/** Before anything connects: get the line to the main window, say which panel this is, borrow a token. */
export async function startDetachedSession(server: string, panelId: string): Promise<void> {
	const base = normalizeServerUrl(server) || getServerUrl();
	const hello = (): void => { if (link) link.send({ type: 'hello', id: link.id, panelId, server: base }); };
	link = await connectToMain((message) => {
		if (message.type === 'token') waiting.get(message.request)?.(message);
		else if (message.type === 'close') void closeSelf();
		else if (normalizeServerUrl(message.server) === base) endSession(base);
	}, hello);
	hello();
	window.addEventListener('pagehide', () => { if (link) link.send({ type: 'bye', id: link.id }); });
	// Center stage is in the main window, so what opens there is passed on.
	window.addEventListener('wabi:navigate', (event) => {
		const { view, channelId, scopeId, noteId } = (event as CustomEvent<{ view?: string; channelId?: string; scopeId?: string; noteId?: string }>).detail ?? {};
		if (link && view) link.send({ type: 'navigate', id: link.id, detail: { view, channelId, scopeId, noteId } });
	});
	const elsewhere = (): void => { if (normalizeServerUrl(getServerUrl()) !== base) detachedEnded.set('other_server'); };
	window.addEventListener('storage', elsewhere);
	elsewhere();
	if (getRememberedWebAuthPair(base)) return;
	borrowSessionFrom(askMain);
	if (!link) detachedEnded.set('unreachable');
	else if (!getAuthToken(base)) await tryRefresh(base);
}

/** Put this panel back beside the page; the main window closes this one. */
export function returnToMain(): void {
	if (!link || !link.send({ type: 'dock', id: link.id })) detachedEnded.set('unreachable');
}
