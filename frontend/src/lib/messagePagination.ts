/**
 * messagePagination.ts
 * Reading a room's history in pages, over the socket's `load-history`.
 *
 * Community rooms, private chats and groups are read the same way. Each view registers itself
 * (`registerHistoryView`) and has rows of its own, a bounded part of the room (historyWindow.ts,
 * historyRuns.ts): the reading position is kept while rows come and go, a jump to any message
 * works, and a second view of the room stays where it is. The stores here are kept per view.
 * `channelHasNewerHistory` is true while its part does not reach the latest message; new messages
 * are then counted, not inserted, because a gap would stand before them.
 *
 * A search through a whole room (`openSearch`) has rows of its own too: what the server found, in
 * parts from the newest on. Changes reach them like any others, and "Load older" finds the next ones.
 */

import { writable, get, type Writable } from 'svelte/store';
import { tick } from 'svelte';
import { getSocket } from './socketConnection';
import { channelMessages, placeOwnMessages } from './messageStore';
import { roomsNotOpened } from './roomsNotOpened';
import { closeRun, historyRun, inRuns, isRun, openRun, roomOf, rowsAt, runsOf } from './historyRuns';
import { cutWindow, FOLLOWING_ROWS, FOLLOWING_SLACK, HISTORY_PAGE, OPENING_PAGE, isLocalRow, isStoredRow, replaceWindow, WINDOW_ROWS, WINDOW_SLACK } from './historyWindow';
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

/** What the server is to look for in a whole room; one of them is enough of `has`. `below`: where it stopped looking before. */
export interface Finding {
	text: string;
	by?: string;
	has?: string[];
	below?: number;
}

interface HistoryOptions {
	beforeMessageId?: string;
	afterMessageId?: string;
	aroundMessageId?: string;
	find?: Finding;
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
	/** Whose rows it is for: one view, or the latest end of a room. */
	key: string;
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
	/** It is the one in the center: links and pinned messages lead there. */
	center?: boolean;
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
	/** Something lies over the messages: put it away. True when there was something. */
	reveal?(): boolean;
	/** Somebody is writing in this view. */
	writing?(): boolean;
}

/** `hidden`: it is there, but expired this moment or kept off the screen by the reader's own filter. */
export type MissingReason = 'gone' | 'failed' | 'hidden';

/** Longer than any answer that is still coming. */
const HISTORY_TIMEOUT_MS = 20_000;
const pendingHistoryRequests = new Map<string, PendingHistoryRequest>();
const newestMessageIds = new Map<string, string | null>();
const historyViews = new Map<string, HistoryView>();
/** Searches that are open, by the key of their rows, and where the server stopped looking: null at the beginning of the room. */
const searches = new Map<string, { find: Finding; below: number | null }>();
/** False for a server from before it could search a room. Asked again after every new connection. */
export const serverSearches = writable(true);
/** A message to show once a view of its room is there. */
const waitingToShow = new Map<string, string>();
const missingListeners = new Set<(reason: MissingReason, channelId: string, messageId: string) => void>();
let historyRequestSequence = 0;

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

function buildHistoryRequestKey(key: string, options?: HistoryOptions): string {
	const parts = [key];
	if (options?.beforeMessageId) parts.push(`before:${options.beforeMessageId}`);
	if (options?.afterMessageId) parts.push(`after:${options.afterMessageId}`);
	if (options?.aroundMessageId) parts.push(`around:${options.aroundMessageId}`);
	if (options?.find) parts.push(`find:${JSON.stringify(options.find)}`);
	if (options?.limit) parts.push(`limit:${options.limit}`);
	return parts.join('|');
}

function createHistoryRequestId(key: string): string {
	return `${roomOf(key)}:${++historyRequestSequence}`;
}

function setFor<T>(store: Writable<Record<string, T>>, key: string, value: T | undefined): void {
	store.update((state) => {
		if (state[key] === value) return state;
		const { [key]: _old, ...rest } = state;
		return value === undefined ? rest : { ...rest, [key]: value };
	});
}

const rowsOf = (key: string): Message[] => rowsAt(get(channelMessages), key) || [];
const viewedIn = (channelId: string): string[] => runsOf(channelId).filter((key) => historyViews.has(key));
const pendingOf = (key: string): PendingHistoryRequest[] =>
	[...pendingHistoryRequests.values()].filter((request) => request.key === key);
const pendingIn = (channelId: string): PendingHistoryRequest[] =>
	[...pendingHistoryRequests.values()].filter((request) => roomOf(request.key) === channelId);

function drop(request: PendingHistoryRequest): void {
	if (request.timer) clearTimeout(request.timer);
	if (pendingHistoryRequests.get(request.requestKey) === request) pendingHistoryRequests.delete(request.requestKey);
	if (!pendingOf(request.key).length) setFor(channelHistoryLoading, request.key, false);
}

/** Where to read on from: the known end of the rows, or the nearest row when that one is gone. */
function cursorOf(key: string, end: 'oldest' | 'newest'): string | null {
	const known = (end === 'oldest' ? get(channelOldestMessageId)[key] : newestMessageIds.get(key)) ?? null;
	const stored = rowsOf(key).filter(isStoredRow);
	if (known && (!stored.length || stored.some((row) => row.id === known))) return known;
	return (end === 'oldest' ? stored[0] : stored[stored.length - 1])?.id ?? null;
}

function setRows(key: string, rows: Message[]): void {
	channelMessages.update((state) => (state[key] === rows ? state : { ...state, [key]: rows }));
}

function holding(views: (HistoryView | undefined)[], change: () => void): void {
	const back = views.flatMap((view) => (view ? [view.hold()] : []));
	change();
	// Twice: long messages are folded once they are drawn and measured. Nothing is painted in between.
	if (back.length) void tick().then(tick).then(() => { for (const put of back) put(); });
}

/** Change what a room shows without moving what its readers are looking at. */
export function withoutMoving(channelId: string, change: () => void): void {
	holding(viewedIn(channelId).map((key) => historyViews.get(key)), change);
}

/** Take rows off one end. A page on its way to that end would leave a gap, so it is not waited for. */
function cutEnd(key: string, keep: 'oldest' | 'newest', max = WINDOW_ROWS): void {
	const result = cutWindow(rowsOf(key), keep, max);
	if (!result.cut) return;
	const kind = keep === 'oldest' ? 'after' : 'before';
	for (const request of pendingOf(key)) if (request.kind === kind) drop(request);
	setRows(key, result.rows);
	const stored = result.rows.filter(isStoredRow);
	if (keep === 'oldest') {
		newestMessageIds.set(key, stored[stored.length - 1]?.id ?? null);
		setFor(channelHasNewerHistory, key, true);
	} else {
		setFor(channelOldestMessageId, key, stored[0]?.id ?? null);
		setFor(channelHasMoreHistory, key, true);
	}
}

/** Cut the end nobody is looking at. */
function cut(key: string, keep: 'oldest' | 'newest'): void {
	const view = historyViews.get(key);
	if (view?.gathers?.()) return;
	const rows = rowsOf(key).filter((row) => !isLocalRow(row));
	const place = view?.place();
	const at = place ? rows.findIndex((row) => row.id === place) : -1;
	// Never up to where somebody reads: the page just cut off would be asked for again at once.
	const near = at < 0 ? 0 : (keep === 'oldest' ? at + 1 : rows.length - at) + OPENING_PAGE;
	cutEnd(key, keep, Math.max(WINDOW_ROWS, near));
}

/** The rows reach the latest message again. */
function attach(key: string): void {
	setFor(channelHasNewerHistory, key, false);
	setFor(channelMissedMessages, key, undefined);
	if (!isRun(key)) return;
	// What was written elsewhere and is not sent yet, or was refused, stands at the end here too.
	const rows = rowsOf(key);
	const known = new Set(rows.flatMap((row) => [row.id, row.clientMessageId]).filter(Boolean));
	const own = (get(channelMessages)[roomOf(key)] || []).filter((row) => isLocalRow(row) && !known.has(row.id) && !known.has(row.clientMessageId));
	if (own.length) setRows(key, [...rows, ...own]);
}

function missing(reason: MissingReason, key: string, messageId: string): void {
	for (const listener of missingListeners) listener(reason, roomOf(key), messageId);
}

/** Bring a message of the rows just set on screen, or the latest one (null). */
function show(key: string, messageId: string | null): void {
	const view = historyViews.get(key);
	if (!view) return;
	void tick().then(tick).then(() => {
		if (historyViews.get(key) !== view || view.show(messageId) || !messageId) return;
		missing(rowsOf(key).some((row) => row.id === messageId) ? 'hidden' : 'gone', key, messageId);
	});
}

// ============================================================================
// PUBLIC API
// ============================================================================

export function loadHistory(key: string, options?: HistoryOptions, purpose: HistoryPurpose = {}): void {
	// The view closed meanwhile: nothing may be kept for it any more.
	if (isRun(key) && !historyViews.has(key) && !searches.has(key)) return;
	const requestKey = buildHistoryRequestKey(key, options);
	const same = pendingHistoryRequests.get(requestKey);
	if (same) { Object.assign(same.purpose, purpose); return; }
	const kind: HistoryKind = options?.beforeMessageId || options?.find?.below !== undefined ? 'before' : options?.afterMessageId ? 'after'
		: options?.aroundMessageId ? 'around' : options?.limit === 1 ? 'preview' : 'latest';
	if (kind === 'latest' && purpose.show === undefined) {
		// The view is opening for one message; the latest ones are only wanted if that fails.
		const coming = pendingOf(key).find((request) => request.kind === 'around');
		if (coming) { coming.purpose.owed = true; return; }
		// Nobody asked to leave the place where somebody reads.
		if (renewAroundReader(key)) return;
	}
	// These two decide which part of the room is shown; an older question has no answer to give then.
	if (kind === 'latest' || kind === 'around') for (const old of pendingOf(key)) drop(old);

	const request: PendingHistoryRequest = {
		requestId: createHistoryRequestId(key), requestKey, key, kind,
		preview: kind === 'preview', options: options ?? {}, purpose: { ...purpose },
		gone: new Set(), changed: new Set(), arrived: new Set(), timer: null
	};
	pendingHistoryRequests.set(requestKey, request);
	setFor(channelHistoryLoading, key, true);
	setFor(channelHistoryFailed, key, undefined);

	const sock = getSocket();
	if (!sock || sock.connected === false) {
		fail(request);
		return;
	}
	request.timer = setTimeout(() => fail(request), HISTORY_TIMEOUT_MS);
	sock.emit('load-history', { requestId: request.requestId, channelId: roomOf(key), ...options });
}

/** Fetch one server-owned row so an unopened DM has a truthful preview. */
export function loadDmPreview(channelId: string): void {
	loadHistory(channelId, { limit: 1 });
}

export function loadOlderHistory(key: string): void {
	const search = searches.get(key);
	if (search) { if (!pendingOf(key).length) searchOn(key, HISTORY_PAGE); return; }
	const oldest = cursorOf(key, 'oldest');
	if (!oldest || pendingOf(key).some((request) => !request.preview)) return;
	const view = historyViews.get(key);
	view?.stopFollowing();
	loadHistory(key, { beforeMessageId: oldest, limit: view?.gathers?.() ? 100 : HISTORY_PAGE });
}

export function loadNewerHistory(key: string): void {
	const newest = cursorOf(key, 'newest');
	if (pendingOf(key).some((request) => !request.preview)) return;
	if (newest) loadHistory(key, { afterMessageId: newest, limit: HISTORY_PAGE });
	else loadLatestHistory(key);
}

/** Go to the end of the room, from wherever the rows shown stand. */
export function loadLatestHistory(key: string): void {
	loadHistory(key, { limit: OPENING_PAGE }, { show: null });
}

/** Ask again for the page that failed. */
export function retryHistory(key: string): void {
	const failed = get(channelHistoryFailed)[key], search = searches.get(key);
	if (failed === 'before') loadOlderHistory(key);
	else if (search) searchRoom(key, search.find);
	else if (failed === 'after') loadNewerHistory(key);
	else loadLatestHistory(key);
}

/** A view of a room just chosen is there this soon. */
const VIEW_OPENS_WITHIN_MS = 500;
/** After this a message is not waited for any more: a visit much later is not about it. */
const VIEW_WAITED_FOR_MS = 10_000;

/** For a room: show the message in the center, once the room is open there; else in a view beside it. */
function showInRoom(channelId: string, messageId: string): void {
	const views = viewedIn(channelId);
	const center = views.find((key) => historyViews.get(key)?.center);
	if (center) { showMessage(center, messageId); return; }
	waitingToShow.set(channelId, messageId);
	const stillWaiting = () => waitingToShow.get(channelId) === messageId;
	setTimeout(() => {
		const beside = viewedIn(channelId).pop();
		if (!beside || !stillWaiting()) return;
		waitingToShow.delete(channelId);
		showMessage(beside, messageId);
	}, VIEW_OPENS_WITHIN_MS);
	setTimeout(() => { if (stillWaiting()) waitingToShow.delete(channelId); }, VIEW_WAITED_FOR_MS);
}

/** Bring a message on screen, from however far back: in one view, or, given a room, where the room is open or opening. */
export function showMessage(key: string, messageId: string): void {
	if (!isRun(key) || searches.has(key)) { showInRoom(roomOf(key), messageId); return; }
	const view = historyViews.get(key);
	if (!view) return;
	if (view.reveal?.()) { void tick().then(() => showMessage(key, messageId)); return; }
	if (view.gathers?.()) {
		// Among the results of a search it would not be seen.
		keepAround(key, rowsOf(key).some((row) => row.id === messageId) ? messageId : null);
		view.endSearch?.();
		void tick().then(() => showMessage(key, messageId));
		return;
	}
	if (view.show(messageId)) return;
	loadHistory(key, { aroundMessageId: messageId, limit: OPENING_PAGE }, { show: messageId });
}

/** Hear about a message that was to be shown and cannot be. */
export function onMessageMissing(listener: (reason: MissingReason, channelId: string, messageId: string) => void): () => void {
	missingListeners.add(listener);
	return () => missingListeners.delete(listener);
}

/** What is known of the rows behind a key, besides the rows. */
const perKey = [channelHistoryLoading, channelHasMoreHistory, channelOldestMessageId, channelHasNewerHistory, channelHistoryFailed, channelMissedMessages] as unknown as Writable<Record<string, unknown>>[];

function forget(key: string): void {
	searches.delete(key);
	for (const request of pendingOf(key)) drop(request);
	for (const store of perKey) setFor(store, key, undefined);
	newestMessageIds.delete(key);
	channelMessages.update((state) => {
		if (!(key in state)) return state;
		const { [key]: _gone, ...rest } = state;
		return rest;
	});
}

/**
 * Call while a view of a room is mounted, with a key of its own (`historyRun`). It begins with the
 * latest messages known. Returns the way to take it back; its rows go with it.
 */
export function registerHistoryView(key: string, view: HistoryView): () => void {
	const channelId = roomOf(key);
	historyViews.set(key, view);
	openRun(key);
	const latest = get(channelMessages)[channelId];
	if (latest) {
		setRows(key, latest);
		for (const store of [channelOldestMessageId, channelHasMoreHistory] as unknown as Writable<Record<string, unknown>>[]) setFor(store, key, get(store)[channelId]);
		newestMessageIds.set(key, newestMessageIds.get(channelId) ?? null);
	}
	const wanted = waitingToShow.get(channelId);
	if (wanted !== undefined) {
		waitingToShow.delete(channelId);
		// After the view has put itself at the end of the room, as it does when it opens.
		void tick().then(tick).then(() => showMessage(key, wanted));
	}
	return () => {
		if (historyViews.get(key) !== view) return;
		historyViews.delete(key);
		closeRun(key);
		forget(key);
	};
}

/** Search a room; what is found stands behind the key. Close it when nobody looks at it any more. */
export function openSearch(channelId: string, find: Finding): string {
	const key = historyRun(channelId);
	openRun(key);
	searchRoom(key, find);
	return key;
}

export function closeSearch(key: string): void {
	closeRun(key);
	forget(key);
}

/** Look from the newest message on. What was found before stands there until the answer comes. */
export function searchRoom(key: string, find: Finding, limit = HISTORY_PAGE): void {
	searches.set(key, { find, below: null });
	loadHistory(key, { find, limit });
}

/** Look on for so many more, from where the server stopped. */
function searchOn(key: string, limit: number): void {
	const search = searches.get(key);
	if (search && search.below !== null) loadHistory(key, { find: { ...search.find, below: search.below }, limit });
}

/** After a search that gathered more than is kept: only the rows around one of them, or the latest. */
export function keepAround(key: string, messageId: string | null): void {
	const rows = rowsOf(key);
	const stored = rows.filter((row) => !isLocalRow(row));
	const at = messageId ? stored.findIndex((row) => row.id === messageId) : stored.length - 1;
	if (stored.length <= WINDOW_ROWS || at < 0) return;
	if (messageId) cutEnd(key, 'oldest', at + 1 + WINDOW_ROWS / 2);
	cutEnd(key, 'newest');
}

/** Cut what new messages made too long, each view at the end its reader is not looking at. */
export function boundHistory(channelId: string): void {
	for (const key of runsOf(channelId)) {
		const rows = get(channelMessages)[key] || [];
		if (rows.length <= FOLLOWING_ROWS + FOLLOWING_SLACK || searches.has(key)) continue;
		const view = historyViews.get(key);
		const place = view?.place();
		if (view && !place && !view.gathers?.()) {
			cutEnd(key, 'newest', FOLLOWING_ROWS);
			continue;
		}
		if (rows.length <= WINDOW_ROWS + WINDOW_SLACK) continue;
		const at = place ? rows.findIndex((row) => row.id === place) : -1;
		// The reader stands nearer to the oldest rows: the newest go, and are loaded again on the way down.
		holding([view], () => cut(key, at >= 0 && at < rows.length / 2 ? 'oldest' : 'newest'));
	}
}

// Somebody who writes wants to see what they wrote, at the end of the room. Another view of the
// room that reads further back stays there, and counts the message like any other.
placeOwnMessages((channelId) => {
	const runs = runsOf(channelId);
	const behind = runs.filter((key) => get(channelHasNewerHistory)[key]);
	const views = viewedIn(channelId);
	// Written from a dialog, say: that is about no view in particular, so only the center goes to it.
	const from = views.filter((key) => historyViews.get(key)?.writing?.())[0] ?? views.find((key) => historyViews.get(key)?.center) ?? views[0];
	const elsewhere = behind.filter((key) => key !== from);
	for (const key of behind) if (!elsewhere.includes(key)) loadLatestHistory(key);
	return runs.filter((key) => !elsewhere.includes(key));
});

// ============================================================================
// INTERNAL EXPORTS FOR SOCKET-MANAGER
// ============================================================================

/** Whether an answer still has somebody waiting for it. */
export function _awaitsHistory(channelId: string, requestId: string | null | undefined): boolean {
	return Boolean(requestId) && pendingIn(channelId).some((request) => request.requestId === requestId);
}

/** A response from an older socket must not settle a new connection's request. */
export function _completeHistoryRequest(channelId: string, requestId: string | null | undefined): PendingHistoryRequest | null {
	if (!requestId) return null;
	const request = pendingIn(channelId).find((candidate) => candidate.requestId === requestId);
	if (!request) return null;
	drop(request);
	return request;
}

type MergeRows = (existing: Message[], incoming: Message[], older?: boolean) => Message[];

/** Put an answered page among the rows of its room. */
export function _applyHistoryPage(
	request: PendingHistoryRequest, page: Message[],
	answer: { hasMore?: boolean; hasNewer?: boolean; found?: { below: number | null } }, merge: MergeRows
): void {
	const { key, kind, purpose, options } = request;
	const attempt = purpose.attempt ?? 0;
	// The page was read before one of its messages changed: what it says of that one is out of date.
	if (attempt < 3 && page.some((message) => request.changed.has(message.id))) {
		loadHistory(key, options, { ...purpose, attempt: attempt + 1 });
		return;
	}
	const incoming = page.filter((message) => !request.gone.has(message.id));
	const search = searches.get(key);
	if (search) {
		// A server from before this has sent the latest messages instead.
		if (!answer.found) { serverSearches.set(false); return; }
		search.below = answer.found.below;
		// What was written while it looked is not in its answer; the view leaves out what does not fit.
		const since = kind === 'before' ? [] : rowsOf(roomOf(key)).filter((row) => request.arrived.has(row.id));
		withoutMoving(roomOf(key), () => setRows(key, kind === 'before' ? merge(rowsOf(key), incoming, true) : merge(incoming, since)));
		setFor(channelHasMoreHistory, key, search.below !== null);
		const left = (options.limit ?? 0) - incoming.length;
		if (left > 0) searchOn(key, left);
		return;
	}
	const rows = rowsOf(key);
	const detached = get(channelHasNewerHistory)[key] === true;
	if (request.preview) {
		if (!detached) setRows(key, merge(rows, incoming));
		return;
	}
	const more = answer.hasMore === true;
	const first = page[0]?.id ?? null;
	const last = page[page.length - 1]?.id ?? null;
	const view = historyViews.get(key);
	if (purpose.show) view?.stopFollowing();

	holding([view], () => {
		if (kind === 'before') {
			setRows(key, merge(rows, incoming, true));
			if (first) setFor(channelOldestMessageId, key, first);
			setFor(channelHasMoreHistory, key, more);
			if (incoming.length) cut(key, 'oldest');
		} else if (kind === 'after') {
			setRows(key, merge(rows, incoming));
			if (last) newestMessageIds.set(key, last);
			if (!purpose.fill) setFor(channelHasNewerHistory, key, more);
			if (incoming.length && !purpose.fill) cut(key, 'newest');
		} else {
			const held = new Set(incoming.map((message) => message.id));
			const stored = rows.filter(isStoredRow);
			// A latest page that meets the rows already there adds to them; a room with a hole in it
			// would look complete, so in every other case the page stands alone.
			const meets = kind === 'latest' && !detached && stored.some((row) => held.has(row.id));
			const longer = meets && !held.has(stored[0].id);
			setRows(key, meets ? merge(rows, incoming) : merge(replaceWindow(rows, incoming), []));
			if (!longer) {
				setFor(channelOldestMessageId, key, first);
				setFor(channelHasMoreHistory, key, more);
			}
			newestMessageIds.set(key, last);
			setFor(channelHasNewerHistory, key, kind === 'around' && answer.hasNewer === true);
		}
	});

	if (!get(channelHasNewerHistory)[key]) {
		attach(key);
		const shown = new Set(rowsOf(key).map((row) => row.id));
		const lost = [...request.arrived].some((id) => !shown.has(id) && !request.gone.has(id));
		const from = last ?? newestMessageIds.get(key);
		if (kind !== 'before' && from && (lost || (purpose.fill && more))) {
			loadHistory(key, { afterMessageId: from, limit: 100 }, { fill: true });
		}
	}
	if (purpose.show !== undefined) show(key, purpose.show);
}

/** Load the rows again around the message somebody is reading. False when nobody reads further back. */
function renewAroundReader(key: string): boolean {
	const view = historyViews.get(key);
	// A search stands among all it gathered, not at one place.
	const place = view?.gathers?.() ? null : view?.place();
	if (!place || !rowsOf(key).some((row) => row.id === place)) return false;
	setFor(channelHasNewerHistory, key, true);
	loadHistory(key, { aroundMessageId: place, limit: 100 }, { renew: true });
	return true;
}

function fail(request: PendingHistoryRequest, gone = false): void {
	const { key, kind, purpose, options } = request;
	drop(request);
	if (request.preview) return;
	if (gone && purpose.renew && options.aroundMessageId) {
		// The message at the top of the screen was removed meanwhile: go by the next one.
		const id = options.aroundMessageId;
		holding([historyViews.get(key)], () => setRows(key, rowsOf(key).filter((row) => row.id !== id)));
		void tick().then(() => { if (!renewAroundReader(key)) loadLatestHistory(key); });
		return;
	}
	if (purpose.show && kind === 'around') {
		missing(gone ? 'gone' : 'failed', key, purpose.show);
		// The room was being opened for this message: it still has to show something.
		if ((purpose.owed && !renewAroundReader(key)) || !rowsOf(key).length) loadHistory(key, { limit: OPENING_PAGE });
		return;
	}
	if (gone && kind === 'around') { loadLatestHistory(key); return; }
	const cursor = options.beforeMessageId ?? options.afterMessageId;
	if (gone && cursor && (purpose.attempt ?? 0) < 5) {
		// The row to read on from ended in the meantime, as with a retention time. Go on from the next.
		setRows(key, rowsOf(key).filter((row) => row.id !== cursor));
		if (get(channelOldestMessageId)[key] === cursor) setFor(channelOldestMessageId, key, null);
		if (newestMessageIds.get(key) === cursor) newestMessageIds.set(key, null);
		const next = cursorOf(key, kind === 'before' ? 'oldest' : 'newest');
		if (next) {
			const place = kind === 'before' ? { beforeMessageId: next } : { afterMessageId: next };
			loadHistory(key, { ...place, limit: options.limit }, { ...purpose, attempt: (purpose.attempt ?? 0) + 1 });
		} else loadLatestHistory(key);
		return;
	}
	// The latest end of a room has no way to read on, so it must not stop taking new messages.
	if (!historyViews.has(key) && !searches.has(key)) return;
	if (purpose.fill || purpose.renew) {
		// What came in meanwhile is not known. Say so instead of showing a room with a hole.
		setFor(channelHasNewerHistory, key, true);
		if (purpose.fill && cursor) {
			const rows = rowsOf(key);
			const end = rows.findIndex((row) => row.id === cursor);
			if (end >= 0) setRows(key, rows.filter((row, index) => index <= end || !isStoredRow(row)));
			newestMessageIds.set(key, cursor);
		}
	}
	setFor(channelHistoryFailed, key, purpose.renew ? 'after' : kind);
}

export function _refuseHistoryRequest(channelId: string, requestId: string | null | undefined, code?: string): void {
	const request = pendingIn(channelId).find((candidate) => candidate.requestId === requestId);
	if (request) fail(request, code === 'gone');
	// A server from before `requestId` was in every refusal.
	else if (!requestId) for (const each of pendingIn(channelId)) fail(each);
}

/**
 * The latest messages of a room just joined. True when they may take the place of what this key holds;
 * false when somebody is reading further back: their rows are then renewed around that place.
 */
export function _acceptsSnapshot(key: string): boolean {
	if (searches.has(key)) return false;
	const coming = pendingOf(key).find((request) => request.kind === 'around');
	if (coming) { coming.purpose.owed = true; return false; }
	if (historyViews.get(key)?.gathers?.()) {
		// What a search gathered is kept; the latest messages are added to it.
		loadHistory(key, { limit: OPENING_PAGE });
		return false;
	}
	return !renewAroundReader(key);
}

/** The snapshot now makes up the rows behind this key. */
export function _snapshotApplied(key: string, messages: Message[], hasMore: boolean): void {
	for (const request of pendingOf(key)) if (request.kind === 'before' || request.kind === 'after') drop(request);
	setFor(channelOldestMessageId, key, messages[0]?.id ?? null);
	newestMessageIds.set(key, messages[messages.length - 1]?.id ?? null);
	setFor(channelHasMoreHistory, key, hasMore);
	setFor(channelHistoryFailed, key, undefined);
	attach(key);
}

/** A message is in the room now, also one of our own: a page read just before does not have it. */
export function _noteArrival(channelId: string, messageId: string): void {
	for (const request of pendingIn(channelId)) request.arrived.add(messageId);
}

/** A new message came. False when it must not be added here, because rows before it are not shown. */
export function _acceptsNewMessage(key: string): boolean {
	if (!get(channelHasNewerHistory)[key]) return true;
	channelMissedMessages.update((state) => ({ ...state, [key]: (state[key] || 0) + 1 }));
	return false;
}

/**
 * A message of our own is stored now. Below a part of the room from further back it was drawn only
 * while it was being sent: left there, a gap would stand before it that nothing marks. The way to
 * the latest messages, asked for as it was written, brings it back. */
export function _dropOwnBelowGap(channelId: string, clientMessageId: string | null | undefined): void {
	if (!clientMessageId) return;
	const behind = viewedIn(channelId).filter((key) => get(channelHasNewerHistory)[key]);
	if (!behind.length) return;
	channelMessages.update((state) => inRuns(state, behind, (rows) => {
		const kept = rows.filter((row) => !(isLocalRow(row) && row.clientMessageId === clientMessageId));
		return kept.length === rows.length ? rows : kept;
	}));
}

/** Tell pages on their way that a message was removed or changed after they were read. */
export function _noteHistoryChange(channelId: string, messageId: string, how: 'gone' | 'changed'): void {
	for (const request of pendingIn(channelId)) request[how].add(messageId);
	if (how !== 'gone') return;
	for (const key of viewedIn(channelId)) if (get(channelHasMoreHistory)[key] && !rowsOf(key).some(isStoredRow)) loadOlderHistory(key);
}

export function _historyCleared(channelId: string): void {
	for (const request of pendingIn(channelId)) drop(request);
	for (const key of runsOf(channelId)) _snapshotApplied(key, [], false);
}

/** The connection is new: what was asked on the old one has no answer any more. */
export function _restartHistoryRequests(): void {
	const wanted = [...pendingHistoryRequests.values()].filter((request) => request.purpose.show);
	_resetHistoryRequests();
	// Somebody may have written in an empty room while there was no connection.
	for (const key of Object.keys(get(channelHasMoreHistory))) if (!rowsOf(key).length) setFor(channelHasMoreHistory, key, undefined);
	for (const { key, options, purpose } of wanted) loadHistory(key, options, purpose);
	// Nobody told this device what went or changed meanwhile among what was found. As many as there were: somebody may be reading the oldest.
	serverSearches.set(true);
	for (const [key, { find }] of searches) searchRoom(key, find, Math.max(HISTORY_PAGE, rowsOf(key).length));
}

export function _resetHistoryRequests(): void {
	for (const request of [...pendingHistoryRequests.values()]) if (request.timer) clearTimeout(request.timer);
	pendingHistoryRequests.clear();
	channelHistoryLoading.set({});
	channelHistoryFailed.set({});
	roomsNotOpened.set({});
}

/** Where this room begins is not known any more, in none of its views: the next answer says it. */
export function _beginningUnknown(channelId: string): void {
	for (const key of runsOf(channelId)) {
		setFor(channelHasMoreHistory, key, undefined);
		setFor(channelOldestMessageId, key, undefined);
	}
}

/** Something of this room stands on screen, if only that it is empty, or what this person has just written. */
export const _showsSomething = (channelId: string): boolean =>
	runsOf(channelId).some((key) => get(channelHasMoreHistory)[key] !== undefined || rowsOf(key).length > 0);

/** Nothing of this room, or of any, is known any more: another account or server, or access that ended. Its rows go too. */
export function _forgetHistory(channelId?: string): void {
	if (channelId === undefined) {
		_resetHistoryRequests();
		searches.clear();
		for (const store of perKey) store.set({});
		newestMessageIds.clear();
		waitingToShow.clear();
		channelMessages.set({});
		return;
	}
	for (const key of runsOf(channelId)) forget(key);
	waitingToShow.delete(channelId);
}
