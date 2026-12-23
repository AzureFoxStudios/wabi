/**
 * messagePagination.ts
 * Reading a room's history in pages, over the socket's `load-history`.
 *
 * Private chats and community rooms use the same requests. A view of a community room also
 * registers itself (`registerHistoryView`): then only a bounded part of the room is held (see
 * historyWindow.ts), the reading position is kept while rows come and go, and a jump to any
 * message works. `channelHasNewerHistory` is true while that part does not reach the latest
 * message; new messages are then counted, not inserted, because a gap would stand before them.
 */

import { writable, get, type Writable } from 'svelte/store';
import { tick } from 'svelte';
import { getSocket } from './socketConnection';
import { channelMessages, onOwnMessageShown } from './messageStore';
import { cutWindow, HISTORY_PAGE, OPENING_PAGE, isLocalRow, isStoredRow, replaceWindow, WINDOW_ROWS, WINDOW_SLACK } from './historyWindow';
import type { Message } from './socket-types';

// ============================================================================
// PAGINATION STORES
// ============================================================================

export const channelHistoryLoading = writable<Record<string, boolean>>({});
export const channelHasMoreHistory = writable<Record<string, boolean>>({});
export const channelOldestMessageId = writable<Record<string, string | null>>({});
/** The room goes on after the last row shown. */
export const channelHasNewerHistory = writable<Record<string, boolean>>({});
/** Which page last failed to load, until it is asked for again. */
export const channelHistoryFailed = writable<Record<string, HistoryKind>>({});
/** New messages that came while the rows shown did not reach the latest one. */
export const channelMissedMessages = writable<Record<string, number>>({});

// ============================================================================
// INTERNAL STATE
// ============================================================================

export type HistoryKind = 'latest' | 'before' | 'after' | 'around' | 'preview';

interface HistoryOptions {
	beforeMessageId?: string;
	afterMessageId?: string;
	aroundMessageId?: string;
	limit?: number;
}

/** What the asker wants to happen when the page is there. */
interface HistoryPurpose {
	/** Bring this message on screen, or the latest one (null). */
	show?: string | null;
	/** The page renews what is on screen after a reconnect; nobody asked for it. */
	renew?: boolean;
	/** The page fills up what came in while an earlier one was on its way. */
	fill?: boolean;
	attempt?: number;
	/** The latest messages were turned away because this page was to come. */
	owed?: boolean;
}

interface PendingHistoryRequest {
	requestId: string;
	requestKey: string;
	channelId: string;
	kind: HistoryKind;
	preview: boolean;
	options: HistoryOptions;
	purpose: HistoryPurpose;
	/** Messages that went, changed or came while the page was on its way. */
	gone: Set<string>;
	changed: Set<string>;
	arrived: Set<string>;
	timer: ReturnType<typeof setTimeout> | null;
}

/** A mounted view of one room, in the center or beside it. */
export interface HistoryView {
	/** The message being read, or null while the view follows the latest one. */
	place(): string | null;
	/** Remember where the rows stand; the answer puts them back there after a change. */
	hold(): () => void;
	/** Rows are about to be replaced to show an older message: stop following the latest. */
	stopFollowing(): void;
	/** Bring a message on screen; null is the latest. False when it is not among the rows drawn. */
	show(messageId: string | null): boolean;
	/** A search is gathering the whole room: nothing is let go of. */
	gathers?(): boolean;
	/** End that search, because a message is to be shown among the others. */
	endSearch?(): void;
}

/** `hidden`: it is there, but expired this moment or kept off the screen by the reader's own filter. */
export type MissingReason = 'gone' | 'failed' | 'hidden';

/** Longer than any answer that is still coming. */
const HISTORY_TIMEOUT_MS = 20_000;
const pendingHistoryRequests = new Map<string, PendingHistoryRequest>();
const newestMessageIds = new Map<string, string | null>();
const historyViews = new Map<string, Set<HistoryView>>();
/** A message to show once a view of its room is there. */
const waitingToShow = new Map<string, string | null>();
const missingListeners = new Set<(reason: MissingReason, channelId: string, messageId: string) => void>();
let historyRequestSequence = 0;

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

function buildHistoryRequestKey(channelId: string, options?: HistoryOptions): string {
	const parts = [channelId];
	if (options?.beforeMessageId) parts.push(`before:${options.beforeMessageId}`);
	if (options?.afterMessageId) parts.push(`after:${options.afterMessageId}`);
	if (options?.aroundMessageId) parts.push(`around:${options.aroundMessageId}`);
	if (options?.limit) parts.push(`limit:${options.limit}`);
	return parts.join('|');
}

function createHistoryRequestId(channelId: string): string {
	return `${channelId}:${++historyRequestSequence}`;
}

function setFor<T>(store: Writable<Record<string, T>>, channelId: string, value: T | undefined): void {
	store.update((state) => {
		if (state[channelId] === value) return state;
		const { [channelId]: _old, ...rest } = state;
		return value === undefined ? rest : { ...rest, [channelId]: value };
	});
}

const rowsOf = (channelId: string): Message[] => get(channelMessages)[channelId] || [];
const viewsOf = (channelId: string): HistoryView[] => [...(historyViews.get(channelId) ?? [])];
const pendingOf = (channelId: string): PendingHistoryRequest[] =>
	[...pendingHistoryRequests.values()].filter((request) => request.channelId === channelId);

function drop(request: PendingHistoryRequest): void {
	if (request.timer) clearTimeout(request.timer);
	if (pendingHistoryRequests.get(request.requestKey) === request) pendingHistoryRequests.delete(request.requestKey);
	if (!pendingOf(request.channelId).length) setFor(channelHistoryLoading, request.channelId, false);
}

/** Where to read on from: the known end of the rows, or the nearest row when that one is gone. */
function cursorOf(channelId: string, end: 'oldest' | 'newest'): string | null {
	const known = (end === 'oldest' ? get(channelOldestMessageId)[channelId] : newestMessageIds.get(channelId)) ?? null;
	const stored = rowsOf(channelId).filter(isStoredRow);
	if (known && (!stored.length || stored.some((row) => row.id === known))) return known;
	return (end === 'oldest' ? stored[0] : stored[stored.length - 1])?.id ?? null;
}

function setRows(channelId: string, rows: Message[]): void {
	channelMessages.update((state) => (state[channelId] === rows ? state : { ...state, [channelId]: rows }));
}

/** Change what a room shows without moving what its readers are looking at. */
export function withoutMoving(channelId: string, change: () => void): void {
	const back = viewsOf(channelId).map((view) => view.hold());
	change();
	// Twice: long messages are folded once they are drawn and measured. Nothing is painted in between.
	if (back.length) void tick().then(tick).then(() => { for (const put of back) put(); });
}

/** Take rows off one end. A page on its way to that end would leave a gap, so it is not waited for. */
function cutEnd(channelId: string, keep: 'oldest' | 'newest', max = WINDOW_ROWS): void {
	const result = cutWindow(rowsOf(channelId), keep, max);
	if (!result.cut) return;
	const kind = keep === 'oldest' ? 'after' : 'before';
	for (const request of pendingOf(channelId)) if (request.kind === kind) drop(request);
	setRows(channelId, result.rows);
	const stored = result.rows.filter(isStoredRow);
	if (keep === 'oldest') {
		newestMessageIds.set(channelId, stored[stored.length - 1]?.id ?? null);
		setFor(channelHasNewerHistory, channelId, true);
	} else {
		setFor(channelOldestMessageId, channelId, stored[0]?.id ?? null);
		setFor(channelHasMoreHistory, channelId, true);
	}
}

/** Cut the end nobody is looking at. Two readers of one room keep all of it. */
function cut(channelId: string, keep: 'oldest' | 'newest'): void {
	const views = viewsOf(channelId);
	if (views.length !== 1 || views[0].gathers?.()) return;
	const rows = rowsOf(channelId).filter((row) => !isLocalRow(row));
	const place = views[0].place();
	const at = place ? rows.findIndex((row) => row.id === place) : -1;
	// Never up to where somebody reads: the page just cut off would be asked for again at once.
	const near = at < 0 ? 0 : (keep === 'oldest' ? at + 1 : rows.length - at) + OPENING_PAGE;
	cutEnd(channelId, keep, Math.max(WINDOW_ROWS, near));
}

/** The rows reach the latest message again. */
function attach(channelId: string): void {
	setFor(channelHasNewerHistory, channelId, false);
	setFor(channelMissedMessages, channelId, undefined);
}

function missing(reason: MissingReason, channelId: string, messageId: string): void {
	for (const listener of missingListeners) listener(reason, channelId, messageId);
}

/** Show a message in every view of its room, or as soon as there is one. */
function show(channelId: string, messageId: string | null): void {
	const views = viewsOf(channelId);
	if (!views.length) { waitingToShow.set(channelId, messageId); return; }
	void tick().then(tick).then(() => {
		const shown = views.map((view) => view.show(messageId)).some(Boolean);
		if (!shown && messageId) missing(rowsOf(channelId).some((row) => row.id === messageId) ? 'hidden' : 'gone', channelId, messageId);
	});
}

// ============================================================================
// PUBLIC API
// ============================================================================

export function loadHistory(channelId: string, options?: HistoryOptions, purpose: HistoryPurpose = {}): void {
	const requestKey = buildHistoryRequestKey(channelId, options);
	const same = pendingHistoryRequests.get(requestKey);
	if (same) { Object.assign(same.purpose, purpose); return; }
	const kind: HistoryKind = options?.beforeMessageId ? 'before' : options?.afterMessageId ? 'after'
		: options?.aroundMessageId ? 'around' : options?.limit === 1 ? 'preview' : 'latest';
	// Nobody asked to leave the place where somebody reads (a second view of the room was opened).
	if (kind === 'latest' && purpose.show === undefined && renewAroundReader(channelId)) return;
	// These two decide which part of the room is shown; an older question has no answer to give then.
	if (kind === 'latest' || kind === 'around') for (const old of pendingOf(channelId)) drop(old);

	const request: PendingHistoryRequest = {
		requestId: createHistoryRequestId(channelId), requestKey, channelId, kind,
		preview: kind === 'preview', options: options ?? {}, purpose: { ...purpose },
		gone: new Set(), changed: new Set(), arrived: new Set(), timer: null
	};
	pendingHistoryRequests.set(requestKey, request);
	setFor(channelHistoryLoading, channelId, true);
	setFor(channelHistoryFailed, channelId, undefined);

	const sock = getSocket();
	if (!sock || sock.connected === false) {
		fail(request);
		return;
	}
	request.timer = setTimeout(() => fail(request), HISTORY_TIMEOUT_MS);
	sock.emit('load-history', { requestId: request.requestId, channelId, ...options });
}

/** Fetch one server-owned row so an unopened DM has a truthful preview. */
export function loadDmPreview(channelId: string): void {
	loadHistory(channelId, { limit: 1 });
}

export function loadOlderHistory(channelId: string): void {
	const oldest = cursorOf(channelId, 'oldest');
	if (!oldest || pendingOf(channelId).some((request) => !request.preview)) return;
	const views = viewsOf(channelId);
	for (const view of views) view.stopFollowing();
	const gathers = views.some((view) => view.gathers?.());
	loadHistory(channelId, { beforeMessageId: oldest, limit: gathers ? 100 : HISTORY_PAGE });
}

export function loadNewerHistory(channelId: string): void {
	const newest = cursorOf(channelId, 'newest');
	if (pendingOf(channelId).some((request) => !request.preview)) return;
	if (newest) loadHistory(channelId, { afterMessageId: newest, limit: HISTORY_PAGE });
	else loadLatestHistory(channelId);
}

/** Go to the end of the room, from wherever the rows shown stand. */
export function loadLatestHistory(channelId: string): void {
	loadHistory(channelId, { limit: OPENING_PAGE }, { show: null });
}

/** Ask again for the page that failed. */
export function retryHistory(channelId: string): void {
	const failed = get(channelHistoryFailed)[channelId];
	if (failed === 'before') loadOlderHistory(channelId);
	else if (failed === 'after') loadNewerHistory(channelId);
	else loadLatestHistory(channelId);
}

/** Bring a message of a room on screen, from however far back. The room must be open or opening. */
export function showMessage(channelId: string, messageId: string): void {
	const views = viewsOf(channelId);
	if (views.some((view) => view.gathers?.())) {
		// Among the results of a search it would not be seen.
		keepAround(channelId, rowsOf(channelId).some((row) => row.id === messageId) ? messageId : null);
		for (const view of views) view.endSearch?.();
		void tick().then(() => showMessage(channelId, messageId));
		return;
	}
	if (views.length && views.map((view) => view.show(messageId)).some(Boolean)) return;
	loadHistory(channelId, { aroundMessageId: messageId, limit: OPENING_PAGE }, { show: messageId });
}

/** Hear about a message that was to be shown and cannot be. */
export function onMessageMissing(listener: (reason: MissingReason, channelId: string, messageId: string) => void): () => void {
	missingListeners.add(listener);
	return () => missingListeners.delete(listener);
}

/** Rooms whose rows were let go of when their reader left. */
const letGo = new Set<string>();

/** Nobody looks at the room any more. The next visit starts at its latest message. */
function left(channelId: string): void {
	waitingToShow.delete(channelId);
	for (const request of pendingOf(channelId)) if (!request.preview) drop(request);
	if (get(channelHasNewerHistory)[channelId]) {
		setRows(channelId, rowsOf(channelId).filter(isLocalRow));
		_forgetHistory(channelId);
		letGo.add(channelId);
	} else cutEnd(channelId, 'newest');
}

/** Call while a view of the room is mounted. Returns the way to take it back. */
export function registerHistoryView(channelId: string, view: HistoryView): () => void {
	const views = historyViews.get(channelId) ?? new Set();
	views.add(view);
	historyViews.set(channelId, views);
	if (letGo.delete(channelId)) loadHistory(channelId, { limit: OPENING_PAGE });
	if (waitingToShow.has(channelId)) {
		const messageId = waitingToShow.get(channelId) ?? null;
		waitingToShow.delete(channelId);
		show(channelId, messageId);
	}
	return () => {
		views.delete(view);
		if (views.size || historyViews.get(channelId) !== views) return;
		historyViews.delete(channelId);
		left(channelId);
	};
}

/** After a search that gathered more than is kept: only the rows around one of them, or the latest. */
export function keepAround(channelId: string, messageId: string | null): void {
	const rows = rowsOf(channelId);
	const stored = rows.filter((row) => !isLocalRow(row));
	const at = messageId ? stored.findIndex((row) => row.id === messageId) : stored.length - 1;
	if (viewsOf(channelId).length !== 1 || stored.length <= WINDOW_ROWS || at < 0) return;
	if (messageId) cutEnd(channelId, 'oldest', at + 1 + WINDOW_ROWS / 2);
	cutEnd(channelId, 'newest');
}

/** Cut a room that new messages made too long, at the end its reader is not looking at. */
export function boundHistory(channelId: string): void {
	const views = viewsOf(channelId);
	const rows = rowsOf(channelId);
	if (views.length !== 1 || rows.length <= WINDOW_ROWS + WINDOW_SLACK) return;
	const place = views[0].place();
	const at = place ? rows.findIndex((row) => row.id === place) : -1;
	// The reader stands nearer to the oldest rows: the newest go, and are loaded again on the way down.
	withoutMoving(channelId, () => cut(channelId, at >= 0 && at < rows.length / 2 ? 'oldest' : 'newest'));
}

export function syncNewerMessages(channelId: string): void {
	const sock = getSocket();
	if (!sock) return;
	sock.emit('sync-newer', { channelId });
}

// Somebody who writes wants to see what they wrote, at the end of the room.
onOwnMessageShown((channelId) => {
	if (get(channelHasNewerHistory)[channelId]) loadLatestHistory(channelId);
});

// ============================================================================
// INTERNAL EXPORTS FOR SOCKET-MANAGER
// ============================================================================

/** A response from an older socket must not settle a new connection's request. */
export function _completeHistoryRequest(channelId: string, requestId: string | null | undefined): PendingHistoryRequest | null {
	if (!requestId) return null;
	const request = pendingOf(channelId).find((candidate) => candidate.requestId === requestId);
	if (!request) return null;
	drop(request);
	return request;
}

type MergeRows = (existing: Message[], incoming: Message[]) => Message[];

/** Put an answered page among the rows of its room. */
export function _applyHistoryPage(
	request: PendingHistoryRequest, page: Message[], answer: { hasMore?: boolean; hasNewer?: boolean }, merge: MergeRows
): void {
	const { channelId, kind, purpose, options } = request;
	const attempt = purpose.attempt ?? 0;
	// The page was read before one of its messages changed: what it says of that one is out of date.
	if (attempt < 3 && page.some((message) => request.changed.has(message.id))) {
		loadHistory(channelId, options, { ...purpose, attempt: attempt + 1 });
		return;
	}
	const incoming = page.filter((message) => !request.gone.has(message.id));
	const rows = rowsOf(channelId);
	const detached = get(channelHasNewerHistory)[channelId] === true;
	if (request.preview) {
		if (!detached) setRows(channelId, merge(rows, incoming));
		return;
	}
	const more = answer.hasMore === true;
	const first = page[0]?.id ?? null;
	const last = page[page.length - 1]?.id ?? null;
	if (purpose.show) for (const view of viewsOf(channelId)) view.stopFollowing();

	withoutMoving(channelId, () => {
		if (kind === 'before') {
			setRows(channelId, merge(rows, incoming));
			if (first) setFor(channelOldestMessageId, channelId, first);
			setFor(channelHasMoreHistory, channelId, more);
			if (incoming.length) cut(channelId, 'oldest');
		} else if (kind === 'after') {
			setRows(channelId, merge(rows, incoming));
			if (last) newestMessageIds.set(channelId, last);
			if (!purpose.fill) setFor(channelHasNewerHistory, channelId, more);
			if (incoming.length && !purpose.fill) cut(channelId, 'newest');
		} else {
			const held = new Set(incoming.map((message) => message.id));
			const stored = rows.filter(isStoredRow);
			// A latest page that meets the rows already there adds to them; a room with a hole in it
			// would look complete, so in every other case the page stands alone.
			const meets = kind === 'latest' && !detached && stored.some((row) => held.has(row.id));
			const longer = meets && !held.has(stored[0].id);
			setRows(channelId, meets ? merge(rows, incoming) : merge(replaceWindow(rows, incoming), []));
			if (!longer) {
				setFor(channelOldestMessageId, channelId, first);
				setFor(channelHasMoreHistory, channelId, more);
			}
			newestMessageIds.set(channelId, last);
			setFor(channelHasNewerHistory, channelId, kind === 'around' && answer.hasNewer === true);
		}
	});

	if (!get(channelHasNewerHistory)[channelId]) {
		attach(channelId);
		const shown = new Set(rowsOf(channelId).map((row) => row.id));
		const lost = [...request.arrived].some((id) => !shown.has(id) && !request.gone.has(id));
		const from = last ?? newestMessageIds.get(channelId);
		if (kind !== 'before' && from && (lost || (purpose.fill && more))) {
			loadHistory(channelId, { afterMessageId: from, limit: 100 }, { fill: true });
		}
	}
	if (purpose.show !== undefined) show(channelId, purpose.show);
}

/** Load the rows again around the message somebody is reading. False when nobody reads further back. */
function renewAroundReader(channelId: string): boolean {
	const place = viewsOf(channelId).map((view) => view.place()).find(Boolean);
	if (!place || !rowsOf(channelId).some((row) => row.id === place)) return false;
	setFor(channelHasNewerHistory, channelId, true);
	loadHistory(channelId, { aroundMessageId: place, limit: 100 }, { renew: true });
	return true;
}

function fail(request: PendingHistoryRequest, gone = false): void {
	const { channelId, kind, purpose, options } = request;
	drop(request);
	if (request.preview) return;
	if (gone && purpose.renew && options.aroundMessageId) {
		// The message at the top of the screen was removed meanwhile: go by the next one.
		const id = options.aroundMessageId;
		withoutMoving(channelId, () => setRows(channelId, rowsOf(channelId).filter((row) => row.id !== id)));
		void tick().then(() => { if (!renewAroundReader(channelId)) loadLatestHistory(channelId); });
		return;
	}
	if (purpose.show && kind === 'around') {
		missing(gone ? 'gone' : 'failed', channelId, purpose.show);
		// The room was being opened for this message: it still has to show something.
		if ((purpose.owed && !renewAroundReader(channelId)) || !rowsOf(channelId).length) loadHistory(channelId, { limit: OPENING_PAGE });
		return;
	}
	if (gone && kind === 'around') { loadLatestHistory(channelId); return; }
	const cursor = options.beforeMessageId ?? options.afterMessageId;
	if (gone && cursor && (purpose.attempt ?? 0) < 5) {
		// The row to read on from ended in the meantime, as with a retention time. Go on from the next.
		setRows(channelId, rowsOf(channelId).filter((row) => row.id !== cursor));
		if (get(channelOldestMessageId)[channelId] === cursor) setFor(channelOldestMessageId, channelId, null);
		if (newestMessageIds.get(channelId) === cursor) newestMessageIds.set(channelId, null);
		const next = cursorOf(channelId, kind === 'before' ? 'oldest' : 'newest');
		if (next) {
			const place = kind === 'before' ? { beforeMessageId: next } : { afterMessageId: next };
			loadHistory(channelId, { ...place, limit: options.limit }, { ...purpose, attempt: (purpose.attempt ?? 0) + 1 });
		} else loadLatestHistory(channelId);
		return;
	}
	// A private chat has no way to read on, so it must not stop taking new messages.
	if (!viewsOf(channelId).length) return;
	if (purpose.fill || purpose.renew) {
		// What came in meanwhile is not known. Say so instead of showing a room with a hole.
		setFor(channelHasNewerHistory, channelId, true);
		if (purpose.fill && cursor) {
			const rows = rowsOf(channelId);
			const end = rows.findIndex((row) => row.id === cursor);
			if (end >= 0) setRows(channelId, rows.filter((row, index) => index <= end || !isStoredRow(row)));
			newestMessageIds.set(channelId, cursor);
		}
	}
	setFor(channelHistoryFailed, channelId, purpose.renew ? 'after' : kind);
}

export function _refuseHistoryRequest(channelId: string, requestId: string | null | undefined, code?: string): void {
	const request = pendingOf(channelId).find((candidate) => candidate.requestId === requestId);
	if (request) fail(request, code === 'gone');
	// A server from before `requestId` was in every refusal.
	else if (!requestId) for (const each of pendingOf(channelId)) fail(each);
}

/**
 * The latest messages of a room just joined. True when they may take the place of what is shown;
 * false when somebody is reading further back: their rows are then renewed around that place.
 */
export function _acceptsSnapshot(channelId: string): boolean {
	const coming = pendingOf(channelId).find((request) => request.kind === 'around');
	if (coming) { coming.purpose.owed = true; return false; }
	// A message of this room is about to be shown; its rows are here already.
	if (waitingToShow.get(channelId)) return false;
	return !renewAroundReader(channelId);
}

/** The snapshot now makes up the rows of the room. */
export function _snapshotApplied(channelId: string, messages: Message[], hasMore: boolean): void {
	for (const request of pendingOf(channelId)) if (request.kind === 'before' || request.kind === 'after') drop(request);
	setFor(channelOldestMessageId, channelId, messages[0]?.id ?? null);
	newestMessageIds.set(channelId, messages[messages.length - 1]?.id ?? null);
	setFor(channelHasMoreHistory, channelId, hasMore);
	setFor(channelHistoryFailed, channelId, undefined);
	attach(channelId);
}

/** A message is in the room now, also one of our own: a page read just before does not have it. */
export function _noteArrival(channelId: string, messageId: string): void {
	for (const request of pendingOf(channelId)) request.arrived.add(messageId);
}

/** A new message came. False when it must not be added, because rows before it are not shown. */
export function _acceptsNewMessage(channelId: string, messageId: string): boolean {
	_noteArrival(channelId, messageId);
	if (!get(channelHasNewerHistory)[channelId]) return true;
	channelMissedMessages.update((state) => ({ ...state, [channelId]: (state[channelId] || 0) + 1 }));
	return false;
}

/** Tell pages on their way that a message was removed or changed after they were read. */
export function _noteHistoryChange(channelId: string, messageId: string, how: 'gone' | 'changed'): void {
	for (const request of pendingOf(channelId)) request[how].add(messageId);
	if (how === 'gone' && get(channelHasMoreHistory)[channelId] && !rowsOf(channelId).some(isStoredRow)) loadOlderHistory(channelId);
}

export function _historyCleared(channelId: string): void {
	for (const request of pendingOf(channelId)) drop(request);
	_snapshotApplied(channelId, [], false);
}

export function _failHistoryRequests(channelId: string): void {
	for (const request of pendingOf(channelId)) drop(request);
	setFor(channelHistoryLoading, channelId, false);
}

/** The connection is new: what was asked on the old one has no answer any more. */
export function _restartHistoryRequests(): void {
	const wanted = [...pendingHistoryRequests.values()].filter((request) => request.purpose.show);
	_resetHistoryRequests();
	for (const { channelId, options, purpose } of wanted) loadHistory(channelId, options, purpose);
}

export function _resetHistoryRequests(): void {
	for (const request of [...pendingHistoryRequests.values()]) if (request.timer) clearTimeout(request.timer);
	pendingHistoryRequests.clear();
	channelHistoryLoading.set({});
	channelHistoryFailed.set({});
}

/** Nothing of these rooms is known any more: another account or server, or access that ended. */
export function _forgetHistory(channelId?: string): void {
	if (channelId === undefined) {
		_resetHistoryRequests();
		for (const store of [channelHasMoreHistory, channelOldestMessageId, channelHasNewerHistory, channelMissedMessages]) store.set({});
		newestMessageIds.clear();
		waitingToShow.clear();
		letGo.clear();
		return;
	}
	for (const request of pendingOf(channelId)) drop(request);
	for (const store of [channelHistoryLoading, channelHasMoreHistory, channelOldestMessageId, channelHasNewerHistory, channelHistoryFailed, channelMissedMessages]) {
		setFor(store as Writable<Record<string, unknown>>, channelId, undefined);
	}
	newestMessageIds.delete(channelId);
	waitingToShow.delete(channelId);
}

export function _getPendingHistoryRequest(channelId: string): PendingHistoryRequest | undefined {
	return pendingOf(channelId)[0];
}

export function _deletePendingHistoryRequest(channelId: string): void {
	_forgetHistory(channelId);
}
