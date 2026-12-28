import { get, writable } from 'svelte/store';
import {
	joinWhiteboardChannel,
	leaveWhiteboard,
	rejoinWhiteboardBoard,
	saveWhiteboardSnapshot,
	sendWhiteboardPatch,
	sendWhiteboardCursor,
	subscribeWhiteboardEvents,
	type WhiteboardAckPayload,
	type WhiteboardJoinedPayload
} from './boardSocket';
import { getChannelBoardId, type WhiteboardDocument, type WhiteboardErrorPayload } from './boardTypes';
import { boardStore, isDirty, setPatchListener } from './boardStore';
import { clearRasterLayerCache, commitUnsentLayers, confirmPaint, hasUnstoredPaint } from './rasterLayers';
import type { FlowRunMessage } from './flowPlayer';
import { fromTransportElement, toTransportElement, type BoardElement } from './elementTypes';
import { currentUser } from '$lib/socket-manager';
import { getServerUrl } from '$lib/serverUrl';

// ---------------------------------------------------------------------------
// Sync status signals
// ---------------------------------------------------------------------------

export const boardSyncReady = writable<boolean>(false);
export const boardSyncError = writable<string | null>(null);
/** This server passes on a flow map that somebody plays. An older one takes it for a forbidden change. */
export const boardFlowRuns = writable<boolean>(false);

// ---------------------------------------------------------------------------
// Patch emission
//
// element:update patches are coalesced: whatever moves within 50ms goes out as one
// event, also a selection of hundreds of things. The server counts events and leaves
// out what moves too fast; the saved board puts that right. The buffer goes out on its
// timer or with flushSnapshotSave, or is dropped on disconnect/conflict (the board is
// put together again and saved there).
// ---------------------------------------------------------------------------

const PATCH_COALESCE_MS = 50;
/** The server refuses a live event over 128 KB. */
const PATCH_MAX_CHARS = 48_000;

interface PendingUpdates {
	changes: Map<string, Record<string, unknown>>;
	timer: ReturnType<typeof setTimeout>;
}

const pendingUpdates = new Map<string, PendingUpdates>();

function sendChange(boardId: string, patch: unknown): void {
	const board = openBoards.get(boardId);
	if (board) board.changes += 1;
	sendWhiteboardPatch(boardId, patch);
}

export function emitCreatePatch(boardId: string, el: BoardElement): void {
	sendChange(boardId, { op: 'create', element: toTransportElement(el) });
}

export function emitUpdatePatch(boardId: string, id: string, changes: Record<string, unknown>): void {
	let pending = pendingUpdates.get(boardId);
	if (!pending) {
		pending = { changes: new Map(), timer: setTimeout(() => flushPendingUpdates(boardId), PATCH_COALESCE_MS) };
		pendingUpdates.set(boardId, pending);
	}
	pending.changes.set(id, { ...pending.changes.get(id), ...changes });
}

function flushPendingUpdates(boardId: string): void {
	const pending = pendingUpdates.get(boardId);
	if (!pending) return;
	clearPendingUpdates(boardId);
	let batch: Array<{ id: string; changes: Record<string, unknown> }> = [];
	let chars = 0;
	const send = () => {
		const [first, ...more] = batch;
		// An older app moves the first one and gets the others with the saved board.
		if (first) sendChange(boardId, { op: 'update', ...first, ...(more.length > 0 ? { more } : {}) });
		batch = [];
		chars = 0;
	};
	for (const [id, changes] of pending.changes) {
		const size = JSON.stringify(changes).length + id.length;
		if (chars + size > PATCH_MAX_CHARS) send();
		batch.push({ id, changes });
		chars += size;
	}
	send();
}

function clearPendingUpdates(boardId: string): void {
	const pending = pendingUpdates.get(boardId);
	if (!pending) return;
	clearTimeout(pending.timer);
	pendingUpdates.delete(boardId);
}

export function emitDeletePatch(boardId: string, ids: string[]): void {
	sendChange(boardId, { op: 'delete', ids });
}

export function emitReorderPatch(boardId: string, id: string, dir: string): void {
	sendChange(boardId, { op: 'reorder', id, dir });
}

export function emitLayerCreatePatch(boardId: string, layer: unknown): void {
	sendChange(boardId, { op: 'layer:create', layer });
}

export function emitLayerUpdatePatch(boardId: string, id: string, changes: Record<string, unknown>): void {
	sendChange(boardId, { op: 'layer:update', id, changes });
}

export function emitLayerDeletePatch(boardId: string, id: string): void {
	sendChange(boardId, { op: 'layer:delete', id });
}

export function emitLayerReorderPatch(boardId: string, id: string, dir: string): void {
	sendChange(boardId, { op: 'layer:reorder', id, dir });
}

/** A round of a flow map. The board itself is not touched by it. */
export function emitFlowRun(boardId: string, message: FlowRunMessage): void {
	if (openBoards.get(boardId)?.joined) sendChange(boardId, message);
}

export function emitLayerSelectPatch(boardId: string, id: string): void {
	sendChange(boardId, { op: 'layer:select', id });
}

// ---------------------------------------------------------------------------
// Remote patch application
// ---------------------------------------------------------------------------

export function applyRemotePatch(payload: { patch: any }): void {
	const patch = payload.patch;
	if (!patch || !patch.op) return;

	switch (patch.op) {
		case 'create': {
			const el = fromTransportElement(patch.element);
			boardStore.addElementSilent(el);
			break;
		}
		case 'update': {
			boardStore.updateElementSilent(patch.id, patch.changes || {});
			for (const one of Array.isArray(patch.more) ? patch.more : []) {
				if (typeof one?.id === 'string') boardStore.updateElementSilent(one.id, one.changes || {});
			}
			break;
		}
		case 'delete': {
			boardStore.deleteElementsSilent(patch.ids || []);
			break;
		}
		case 'reorder': {
			// Reorder is harder to do silently; reload on next snapshot
			break;
		}
		case 'layer:create': {
			boardStore.ensureLayerSilent(patch.layer || {});
			break;
		}
		case 'layer:update': {
			if (typeof patch.id === 'string') {
				boardStore.updateLayerSilent(patch.id, patch.changes || {});
			}
			break;
		}
		case 'layer:delete': {
			if (typeof patch.id === 'string') {
				boardStore.deleteLayerSilent(patch.id);
			}
			break;
		}
		case 'layer:reorder': {
			if (typeof patch.id === 'string' && typeof patch.dir === 'string') {
				boardStore.reorderLayerSilent(patch.id, patch.dir as 'front' | 'back' | 'forward' | 'backward');
			}
			break;
		}
		case 'layer:select': {
			if (typeof patch.id === 'string') {
				boardStore.setActiveLayerIdSilent(patch.id);
			}
			break;
		}
		case 'replace': {
			const document = patch.document as WhiteboardDocument | undefined;
			if (!document) return;
			applyRemoteSnapshot({ document });
			break;
		}
	}
}

export function applyRemoteSnapshot(payload: { document: WhiteboardDocument }): void {
	const doc = payload.document;
	if (!doc) return;
	boardStore.takeDocument(doc);
}

// ---------------------------------------------------------------------------
// Snapshot persistence
// ---------------------------------------------------------------------------

const SNAPSHOT_DEBOUNCE_MS = 2000;

const snapshotTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function scheduleSnapshotSave(boardId: string): void {
	const existing = snapshotTimers.get(boardId);
	if (existing) clearTimeout(existing);
	snapshotTimers.set(boardId, setTimeout(() => {
		snapshotTimers.delete(boardId);
		flushSnapshotSave(boardId);
	}, SNAPSHOT_DEBOUNCE_MS));
}

interface OpenBoard {
	/** The server has given the board on this connection. Until then a save would be refused or lost. */
	joined: boolean;
	/** Give the board up. One left with something unsaved stays joined until the server has it. */
	end: () => void;
	/**
	 * The last save the server has not confirmed. While `wait` runs its answer is awaited, and nothing else is saved.
	 * `before`: how many boards still come that were asked for before it. `again`: another save with this version was
	 * sent, and the server takes one of them.
	 */
	sent: { document: WhiteboardDocument; through: number; before: number; again: boolean; wait?: ReturnType<typeof setTimeout> } | null;
	/** How often the server was asked for the board and has not answered. */
	asked: number;
	/** Live changes the server has not answered. */
	changes: number;
}

const openBoards = new Map<string, OpenBoard>();
/** After this long without an answer to a save the server is asked for the board, which says whether the save is in it. */
const SAVE_ANSWER_MS = 10_000;

/** On a slow connection the question waits behind the save. So it is not put again and again, but each time after twice as long. */
function awaitAnswer(boardId: string, board: OpenBoard, ms = SAVE_ANSWER_MS): void {
	if (!board.sent) return;
	board.sent.wait = setTimeout(() => {
		awaitAnswer(boardId, board, ms * 2);
		askForBoard(boardId);
	}, ms);
}

function askForBoard(boardId: string): void {
	const board = openBoards.get(boardId);
	if (!board) return;
	board.asked += 1;
	rejoinWhiteboardBoard(boardId);
}

function stopWaiting({ sent }: OpenBoard): void {
	if (!sent) return;
	clearTimeout(sent.wait);
	sent.wait = undefined;
}

export function flushSnapshotSave(boardId: string): void {
	cancelSnapshotSave(boardId);
	flushPendingUpdates(boardId);
	const board = openBoards.get(boardId);
	if (!board?.joined || !boardStore.hasUnsaved(boardId)) return;
	if (board.sent?.wait) return scheduleSnapshotSave(boardId);
	const document = boardStore.getSnapshotDocument(boardId);
	// An earlier save with this version may still arrive.
	const again = board.sent?.document.version === document.version;
	board.sent = { document, through: boardStore.ownAt(boardId), before: board.asked, again };
	awaitAnswer(boardId, board);
	boardStore.told(boardId);
	saveWhiteboardSnapshot(boardId, document);
}

export function cancelSnapshotSave(boardId: string): void {
	const existing = snapshotTimers.get(boardId);
	if (existing) {
		clearTimeout(existing);
		snapshotTimers.delete(boardId);
	}
}

// ---------------------------------------------------------------------------
// Cursor broadcast
// ---------------------------------------------------------------------------

let lastCursorBroadcast = 0;
let lastCursorX = Number.NaN;
let lastCursorY = Number.NaN;

export function broadcastCursor(boardId: string, data: { x: number; y: number; username: string; color: string }): void {
	const now = Date.now();
	if (now - lastCursorBroadcast < 100 || (Math.abs(data.x - lastCursorX) < 2 && Math.abs(data.y - lastCursorY) < 2)) return;
	lastCursorBroadcast = now;
	lastCursorX = data.x;
	lastCursorY = data.y;
	sendWhiteboardCursor(boardId, data);
}

// ---------------------------------------------------------------------------
// Sync session lifecycle
// ---------------------------------------------------------------------------

export interface SyncSession {
	destroy: () => void;
}

// After VERSION_CONFLICT the board is joined again: the server gives it as it is now, and what
// is not saved goes back on top. More than 3 times within 10 s that waits, so that boards many
// people draw on do not ask in a loop.
const REJOIN_LIMIT = 3;
const REJOIN_WINDOW_MS = 10000;
let conflictRejoinAt: number[] = [];

function rejoinAfterConflict(boardId: string): void {
	const now = Date.now();
	conflictRejoinAt = conflictRejoinAt.filter((t) => now - t < REJOIN_WINDOW_MS);
	if (conflictRejoinAt.length >= REJOIN_LIMIT) {
		setTimeout(() => askForBoard(boardId), REJOIN_WINDOW_MS);
		return;
	}
	conflictRejoinAt.push(now);
	askForBoard(boardId);
}

function handleSyncError(
	payload: WhiteboardErrorPayload,
	channelId: string,
	handlers: {
		onError?: (payload: any) => void;
	}
): void {
	const boardId = getChannelBoardId(channelId);
	const code = payload.code;
	switch (code) {
		case 'VERSION_CONFLICT':
			// Somebody else saved first. Theirs comes with the join, and this person's is saved on top.
			clearPendingUpdates(boardId);
			cancelSnapshotSave(boardId);
			rejoinAfterConflict(boardId);
			break;
		case 'RATE_LIMITED':
			// boardSocket.ts kept the board and saves it again.
			return;
		case 'DESKTOP_REQUIRED':
			boardSyncError.set('This whiteboard is desktop-only. Open the desktop app to edit it.');
			break;
		case 'READ_ONLY':
			boardSyncError.set('This whiteboard is read-only — you can view but not edit.');
			break;
		default:
			boardSyncError.set(payload.message || 'Whiteboard error');
			break;
	}
	handlers.onError?.(payload);
}

/** Whose unsaved changes a board holds: on another server the same room name is another board. */
const boardOwners = new Map<string, string>();

function boardOwner(): string {
	const user = get(currentUser);
	return `${getServerUrl()} ${user?.dbUserId ?? user?.id ?? ''}`;
}

function forgetBoard(boardId: string): void {
	boardStore.forget(boardId);
	clearRasterLayerCache();
}

export function createSyncSession(
	channelId: string,
	handlers: {
		onRemotePatch?: (payload: any) => void;
		onRemoteCursor?: (payload: any) => void;
		onPresence?: (payload: any) => void;
		onError?: (payload: any) => void;
		onReady?: () => void;
		/** This person and somebody else changed the same things; both versions are on the board. */
		onKeptBoth?: (count: number) => void;
	} = {}
): SyncSession {
	const boardId = getChannelBoardId(channelId);
	const owner = boardOwner();
	const before = openBoards.get(boardId);
	before?.end();
	if (boardOwners.has(boardId) && boardOwners.get(boardId) !== owner) forgetBoard(boardId);
	boardOwners.set(boardId, owner);
	boardStore.setBoardId(boardId);
	boardSyncReady.set(false);
	boardSyncError.set(null);
	boardFlowRuns.set(false);
	const localUser = get(currentUser);
	let hasHydratedFromSnapshot = false;

	// Guests carry no JWT identity — the server rejects whiteboard:join with
	// UNAUTHORIZED ("Authentication required") even though local drawing works
	// fine. Skip the socket session entirely so no red error toasts surface;
	// the board stays fully functional as a local-only scratchpad. Raster
	// commits still upload through their own guest-session REST path.
	if (typeof localUser?.dbUserId !== 'number') {
		boardSyncReady.set(true);
		handlers.onReady?.();
		return {
			destroy() {
				boardStore.forget(boardId);
				boardSyncReady.set(false);
				boardSyncError.set(null);
			}
		};
	}

	const board: OpenBoard = { joined: false, sent: boardStore.hasUnsaved(boardId) ? before?.sent ?? null : null, asked: 0, changes: 0, end };
	openBoards.set(boardId, board);
	/** Nobody has seen what was done here since the server last gave the board. */
	let away = true;
	/** The person has gone elsewhere; only what is not saved keeps the board. */
	let left = false;
	const allSaved = () => !boardStore.hasUnsaved(boardId) && !hasUnstoredPaint(boardId);
	/** The board as the server has it. */
	const take = (document: WhiteboardDocument) => {
		const both = boardStore.takeDocument(document, boardId, away);
		confirmPaint(boardId);
		return both;
	};
	/** What was painted is stored first. Then it is on the board, which is saved like the rest. */
	const savePaint = () => commitUnsentLayers(boardId, left).then(() => {
		if (!left || !board.joined || openBoards.get(boardId) !== board) return;
		if (allSaved()) end();
		else flushSnapshotSave(boardId);
	});

	const onBoard = (payload: WhiteboardJoinedPayload) => {
		if (payload.boardId !== boardId) return;
		if (left && boardOwner() !== owner) {
			end();
			forgetBoard(boardId);
			return;
		}
		board.asked = Math.max(0, board.asked - 1);
		// The board as it was before the last save. It brings nothing new, and what was changed back here since
		// would be taken for saved. Asked for before that save, it does not even say that the server lacks it.
		const earlier = board.sent?.document.version === payload.document.version;
		if (earlier && board.sent!.wait && board.sent!.before > 0) {
			board.sent!.before -= 1;
			return;
		}
		const both = earlier ? 0 : take(payload.document);
		const canWrite = typeof payload.capability !== 'object' || payload.capability.write;
		board.joined = true;
		board.changes = 0;
		stopWaiting(board);
		if (!earlier) board.sent = null;
		away = false;
		if (canWrite) flushSnapshotSave(boardId);
		if (left) {
			if (!canWrite || allSaved()) end();
			else void savePaint();
			return;
		}
		if (canWrite) void savePaint();
		if (!hasHydratedFromSnapshot) {
			hasHydratedFromSnapshot = true;
			handlers.onReady?.();
		}
		boardFlowRuns.set(canWrite && typeof payload.capability === 'object' && payload.capability.flowRuns === true);
		boardSyncReady.set(true);
		boardSyncError.set(canWrite ? null : 'This board is read-only for your role or device.');
		if (both > 0) handlers.onKeptBoth?.(both);
	};

	// Subscribe to remote events
	const unsubEvents = subscribeWhiteboardEvents({
		onJoined: onBoard,
		onLeft: (payload) => {
			if (payload.boardId !== boardId || left) return;
			boardSyncReady.set(false);
		},
		onSnapshot: (payload) => {
			if (payload.boardId !== boardId || !board.joined) return;
			take(payload.document);
			if (left) void savePaint();
		},
		onPatch: (payload) => {
			// After leaving, the store shows another board; the saved one brings what others draw.
			if (payload.boardId !== boardId || left) return;
			applyRemotePatch(payload);
			handlers.onRemotePatch?.(payload);
		},
		onCursor: (payload) => {
			if (payload.boardId !== boardId || left) return;
			handlers.onRemoteCursor?.(payload);
		},
		onPresence: (payload) => {
			if (payload.boardId !== boardId || left) return;
			handlers.onPresence?.(payload);
		},
		onAck: (payload: WhiteboardAckPayload) => {
			if (payload.boardId && payload.boardId !== boardId) return;
			if (typeof payload.version === 'number') {
				boardStore.setVersion(payload.version, boardId);
			}
			// The answer to a save names no patch; that to a patch has at least an empty name.
			if ((payload.patchId as string | null) !== null) {
				board.changes = Math.max(0, board.changes - 1);
				return;
			}
			// The server counts up by one with each save.
			if (!board.sent || payload.version !== board.sent.document.version + 1) return;
			stopWaiting(board);
			if (board.sent.again) {
				// It does not say which of them it took. The board does.
				awaitAnswer(boardId, board);
				askForBoard(boardId);
				return;
			}
			boardStore.confirmSaved(boardId, board.sent.document, board.sent.through);
			confirmPaint(boardId);
			board.sent = null;
			if (left) {
				if (boardStore.hasUnsaved(boardId)) flushSnapshotSave(boardId);
				else void savePaint();
			} else if (boardStore.hasUnsaved(boardId) && !snapshotTimers.has(boardId)) {
				scheduleSnapshotSave(boardId);
			}
		},
		onError: (payload) => {
			if (payload.boardId && payload.boardId !== boardId) return;
			const onlySaves = payload.code === 'RATE_LIMITED' || payload.code === 'VERSION_CONFLICT';
			// Any other refusal does not say what it refuses. While live changes are unanswered it is taken for one of those.
			if (!onlySaves && (board.changes > 0 || !payload.boardId)) {
				board.changes = Math.max(0, board.changes - 1);
				if (!left) handleSyncError(payload, channelId, handlers);
				return;
			}
			// Refused: it stays unsaved here, and goes with the next change.
			if (payload.code !== 'RATE_LIMITED') stopWaiting(board);
			if (left && !onlySaves) return end();
			handleSyncError(payload, channelId, left ? {} : handlers);
		},
		onDisconnect: () => {
			// Until a fresh whiteboard:joined brings the board nothing is sent. What is drawn
			// here meanwhile stays in the store and is saved on top of it.
			clearPendingUpdates(boardId);
			if (board.joined) boardStore.told(boardId);
			board.joined = false;
			stopWaiting(board);
			board.sent = null;
			board.asked = board.changes = 0;
			away = true;
			if (!left) boardSyncReady.set(false);
		}
	});

	// Wire patch listener so boardStore mutations emit patches.
	// Undo/redo ('replace') stays local-only — it is persisted via snapshot.
	setPatchListener((type, payload) => {
		scheduleSnapshotSave(boardId);
		if (!board.joined) return;
		switch (type) {
			case 'create':
				emitCreatePatch(boardId, payload as BoardElement);
				break;
			case 'update': {
				const p = payload as { id: string; changes?: Record<string, unknown> };
				emitUpdatePatch(boardId, p.id, p.changes || {});
				break;
			}
			case 'delete': {
				const p = payload as { ids: string[] };
				emitDeletePatch(boardId, p.ids);
				break;
			}
			case 'reorder': {
				const p = payload as { id: string; dir: string };
				emitReorderPatch(boardId, p.id, p.dir);
				break;
			}
			case 'layer:create': {
				emitLayerCreatePatch(boardId, payload);
				break;
			}
			case 'layer:update': {
				const p = payload as { id: string; changes?: Record<string, unknown> };
				emitLayerUpdatePatch(boardId, p.id, p.changes || {});
				break;
			}
			case 'layer:delete': {
				const p = payload as { id: string };
				emitLayerDeletePatch(boardId, p.id);
				break;
			}
			case 'layer:reorder': {
				const p = payload as { id: string; dir: string };
				emitLayerReorderPatch(boardId, p.id, p.dir);
				break;
			}
			case 'layer:select': {
				const p = payload as { id: string };
				emitLayerSelectPatch(boardId, p.id);
				break;
			}
		}
	});

	// Debounced snapshot persistence on any local mutation.
	const unsubDirty = isDirty.subscribe((dirty) => {
		if (dirty) scheduleSnapshotSave(boardId);
	});

	// Join the channel
	joinWhiteboardChannel(channelId);

	// Flush on visibility change and beforeunload
	const onVisChange = () => {
		if (document.hidden) flushSnapshotSave(boardId);
	};
	const onBeforeUnload = (event: BeforeUnloadEvent) => {
		// Without a connection, or behind a save that is still on its way, closing the page would lose it.
		const held = !board.joined || !!board.sent?.wait;
		flushSnapshotSave(boardId);
		if ((held && boardStore.hasUnsaved(boardId)) || hasUnstoredPaint(boardId)) event.preventDefault();
	};
	document.addEventListener('visibilitychange', onVisChange);
	window.addEventListener('beforeunload', onBeforeUnload);

	function end(): void {
		openBoards.delete(boardId);
		stopWaiting(board);
		unsubDirty();
		cancelSnapshotSave(boardId);
		clearPendingUpdates(boardId);
		unsubEvents();
		leaveWhiteboard(boardId);
		if (!boardStore.hasUnsaved(boardId)) boardStore.forget(boardId);
		document.removeEventListener('visibilitychange', onVisChange);
		window.removeEventListener('beforeunload', onBeforeUnload);
	}

	return {
		destroy() {
			// The board was opened a second time, and that one goes on.
			if (openBoards.get(boardId) !== board) return;
			flushSnapshotSave(boardId);
			setPatchListener(null);
			unsubDirty();
			left = true;
			if (allSaved()) end();
			else {
				// Whoever clears the board on screen after this does not clear what is still to be saved.
				boardStore.setBoardId('');
				void savePaint();
			}
			boardSyncReady.set(false);
			boardSyncError.set(null);
		}
	};
}
