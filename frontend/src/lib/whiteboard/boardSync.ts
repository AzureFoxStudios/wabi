import { get, writable } from 'svelte/store';
import {
	joinWhiteboardChannel,
	leaveWhiteboard,
	rejoinWhiteboardBoard,
	saveWhiteboardChange,
	saveWhiteboardSnapshot,
	sendWhiteboardPatch,
	sendWhiteboardCursor,
	subscribeWhiteboardEvents,
	type WhiteboardAckPayload,
	type WhiteboardJoinedPayload
} from './boardSocket';
import { getChannelBoardId, type WhiteboardDocument } from './boardTypes';
import { BOARD_BYTES, bytesOf, CHANGE_BYTES } from './boardSize';
import type { BoardChange } from './boardChange';
import { boardStore, isDirty, policy, SAVED_BY_THEMSELVES_MS, setPatchListener } from './boardStore';
import { clearRasterLayerCache, commitUnsentLayers, confirmPaint, hasUnstoredPaint, unstoredPaint } from './rasterLayers';
import type { FlowRunMessage } from './flowPlayer';
import { fromTransportElement, toTransportElement, type BoardElement } from './elementTypes';
import { currentUser } from '$lib/socket-manager';
import { getServerUrl } from '$lib/serverUrl';

// ---------------------------------------------------------------------------
// Sync status signals
// ---------------------------------------------------------------------------

export const boardSyncReady = writable<boolean>(false);
/** Why the board on screen is not open, or only to look at: the server's code for it. */
export const boardSyncError = writable<string | null>(null);
/** Why the server does not take what this person drew: its code. It is on this page and nowhere else. */
export const boardRefused = writable<string | null>(null);
/** How full the board on screen is. Over 1 the server does not keep it, and what is too much is on this page only. */
export const boardFill = writable<number>(0);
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
/** One event of many moved things is no larger than this. */
const PATCH_BATCH_BYTES = 48_000;

interface PendingUpdates {
	changes: Map<string, Record<string, unknown>>;
	timer: ReturnType<typeof setTimeout>;
}

const pendingUpdates = new Map<string, PendingUpdates>();

function sendChange(boardId: string, patch: unknown, bytes = bytesOf(patch)): void {
	// A larger one would be refused. The others get it with the saved board.
	if (bytes > CHANGE_BYTES) return;
	const board = openBoards.get(boardId);
	if (board) board.live += 1;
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
	const pending = pendingUpdates.get(boardId), board = openBoards.get(boardId);
	if (!pending) return;
	clearPendingUpdates(boardId);
	const changes = [...pending.changes].map(([id, changes]) => ({ id, changes, bytes: bytesOf(changes) + id.length + 24 }));
	const whole = changes.reduce((sum, { bytes }) => sum + bytes, 0);
	if (board && !(board.joined && !board.refused && plenty(board, whole)) && !shared(boardId, board)) return;
	let batch: Array<{ id: string; changes: Record<string, unknown> }> = [];
	let bytes = 0;
	const send = () => {
		const [first, ...more] = batch;
		// An older app moves the first one and gets the others with the saved board.
		if (first) sendChange(boardId, { op: 'update', ...first, ...(more.length > 0 ? { more } : {}) }, bytes + 24);
		batch = [];
		bytes = 0;
	};
	for (const one of changes) {
		if (bytes + one.bytes > PATCH_BATCH_BYTES) send();
		batch.push({ id: one.id, changes: one.changes });
		bytes += one.bytes;
	}
	send();
}

function clearPendingUpdates(boardId: string): void {
	const pending = pendingUpdates.get(boardId);
	if (!pending) return;
	clearTimeout(pending.timer);
	pendingUpdates.delete(boardId);
}

/** So many go in one event. All of a full layer would be too large for one. */
const IDS_AT_ONCE = 1000;

export function emitDeletePatch(boardId: string, ids: string[]): void {
	for (let from = 0; from < ids.length; from += IDS_AT_ONCE) sendChange(boardId, { op: 'delete', ids: ids.slice(from, from + IDS_AT_ONCE) });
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
			boardStore.updateElementsSilent([patch, ...(Array.isArray(patch.more) ? patch.more : [])]
				.filter((one) => typeof one?.id === 'string').map(({ id, changes }) => ({ id, partial: changes || {} })));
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
		// Which layer they draw on. An older app says it, and it is nobody else's concern.
		case 'layer:select':
			break;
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
	/** The person has gone elsewhere; only what is not saved keeps the board. */
	left: boolean;
	/** Give the board up. One left with something unsaved stays joined until the server has it, or does not take it. */
	end: () => void;
	/**
	 * The last save the server has not confirmed. While `wait` runs its answer is awaited, and nothing else is saved.
	 * `before`: how many boards still come that were asked for before it. `again`: another save with this version was
	 * sent, and the server takes one of them. `change`: only this was sent, and the answer names `id`.
	 * `taken`: it is in the board since this version, in whatever form the server gave it.
	 */
	sent: { document: WhiteboardDocument; through: number; before: number; again: boolean; id?: string; change?: BoardChange; taken?: number; wait?: ReturnType<typeof setTimeout> } | null;
	/** This server takes a save of only what changed, and says what others saved in the same way. */
	changes: boolean;
	/** Until it is looked at whether others have saved what they drew. */
	forOthers?: ReturnType<typeof setTimeout>;
	/** How many live changes the server has not answered. An error says neither to which of them it belongs, nor whether to a save. */
	live: number;
	/** How often the server was asked for the board and has not answered, and when it was last. */
	asked: number;
	askedAt: number;
	/** The most bytes this server keeps of the board, as far as is known. */
	limit: number;
	/** How many bytes it has as it is here, or a few more. */
	size: number;
	/** That is more than the limit. */
	full: boolean;
	/** The server said that this person may draw. `checked`: since it last refused that, and nothing was saved after it. */
	write: boolean;
	checked: boolean;
	/** The server does not take what this person drew, and gave this code for it. */
	refused: string | null;
	/** Runs until a save that was too much for now is tried again. */
	later?: ReturnType<typeof setTimeout>;
	/** When it was joined again because somebody else had saved first. */
	conflicts: number[];
}

const openBoards = new Map<string, OpenBoard>();

/** Whether the server would keep the board as it is here now. What was too much for it is saved once there is room. */
function fits(boardId: string, board: OpenBoard): boolean {
	const wasFull = board.full;
	board.size = boardStore.bytes(boardId);
	board.full = board.size > board.limit;
	if (!board.left) boardFill.set(board.size / board.limit);
	if (wasFull && !board.full && boardStore.hasUnsaved(boardId)) scheduleSnapshotSave(boardId);
	return !board.full;
}

/** So many bytes more this board can take. A guest's is on this page only. */
export function roomOn(boardId: string): number {
	const board = openBoards.get(boardId);
	return board ? board.limit - boardStore.bytes(boardId) : Infinity;
}

/** Even if so much came on top there would be room. Then nothing is measured, for that takes time while many things move. */
function plenty(board: OpenBoard, bytes: number): boolean {
	if (board.full || board.size + bytes > board.limit) return false;
	board.size += bytes;
	return true;
}

/**
 * Whether what somebody else just changed may stay on the board here. An older app shows others what the server does not
 * keep, and two people can fill the last place at once. With that on this board too, this person could save nothing any
 * more. Whatever the server does take comes with the saved board.
 */
function mayStay(boardId: string, board: OpenBoard): boolean {
	const { size, full } = board;
	if (fits(boardId, board) || board.size <= size) return true;
	// It is this person's own drawing that is too much. The others go on.
	return full && boardStore.bytesOfOthers(boardId) <= board.limit;
}

/** Others are shown what the server keeps. With something on their board that it does not take, nobody could save any more. */
const shared = (boardId: string, board: OpenBoard): boolean => board.joined && !board.refused && fits(boardId, board);

function refuse(board: OpenBoard, code: string | null): void {
	board.refused = code;
	clearTimeout(board.later);
	if (!board.left) boardRefused.set(code);
}

/** These pass by themselves: the server is full, or this person wrote a lot in the last hour. */
const FOR_NOW = ['too_much_written', 'server_full'];
const LATER_MS = 120_000;

/** This person wants it tried once more. */
export function tryBoardAgain(boardId: string): void {
	const board = openBoards.get(boardId);
	if (!board) return;
	refuse(board, null);
	boardSyncError.set(null);
	stopWaiting(board);
	board.checked = false;
	if (board.joined) flushSnapshotSave(boardId);
	else rejoinWhiteboardBoard(boardId);
}

/** After this long without an answer to a save the server is asked for the board, which says whether the save is in it. */
const SAVE_ANSWER_MS = 10_000;
/** The bytes one bar of signal carries in a millisecond. A large board takes minutes there, and so does the answer. */
const SLOW_LINE = 4;
const answerTime = (boardId: string): number => Math.max(SAVE_ANSWER_MS, boardStore.bytes(boardId) / SLOW_LINE);

/** On a slow connection the question waits behind the save. So it is not put again and again, but each time after twice as long. */
function awaitAnswer(boardId: string, board: OpenBoard, ms = answerTime(boardId)): void {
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
	board.askedAt = Date.now();
	rejoinWhiteboardBoard(boardId);
}

function stopWaiting({ sent }: OpenBoard): void {
	if (!sent) return;
	clearTimeout(sent.wait);
	sent.wait = undefined;
}

let saves = 0;

/** `forOthers`: also when this person did nothing. */
export function flushSnapshotSave(boardId: string, forOthers = false): void {
	flushPendingUpdates(boardId);
	const board = openBoards.get(boardId), room = !board || fits(boardId, board);
	cancelSnapshotSave(boardId);
	if (!board?.joined || (!boardStore.hasUnsaved(boardId) && !forOthers)) return;
	if (board.sent?.wait) return scheduleSnapshotSave(boardId);
	// It would only be refused. For whoever may just look that stays so until the board is opened again.
	if (!room || board.refused === 'READ_ONLY') return board.left ? board.end() : undefined;
	const document = boardStore.getSnapshotDocument(boardId);
	// An earlier save with this version may still arrive.
	const again = board.sent?.document.version === document.version;
	const change = board.changes ? boardStore.changeToSave(boardId) : null;
	board.sent = { document, through: boardStore.ownAt(boardId), before: board.asked, again, ...(change ? { change, id: `${saves += 1}` } : {}) };
	awaitAnswer(boardId, board);
	boardStore.told(boardId);
	if (change) saveWhiteboardChange(boardId, board.sent.id!, document.version, change);
	else saveWhiteboardSnapshot(boardId, document);
}

/**
 * What others drew while this person saved is theirs to save. If that does not happen, because their page is gone, it is
 * done from here, once.
 */
function saveForOthers(boardId: string, board: OpenBoard): void {
	if (!board.changes || board.left || board.forOthers || !boardStore.unsavedOfOthers(boardId).all) return;
	board.forOthers = setTimeout(() => {
		board.forOthers = undefined;
		if (openBoards.get(boardId) !== board || !board.changes || board.left || !board.write || board.refused) return;
		if (boardStore.unsavedOfOthers(boardId).late) flushSnapshotSave(boardId, true);
		else saveForOthers(boardId, board);
	}, SAVED_BY_THEMSELVES_MS);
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

function saveAgainNow(board: OpenBoard): boolean {
	const now = Date.now();
	board.conflicts = board.conflicts.filter((t) => now - t < REJOIN_WINDOW_MS);
	if (board.conflicts.length >= REJOIN_LIMIT) return false;
	board.conflicts.push(now);
	return true;
}

function rejoinAfterConflict(boardId: string, board: OpenBoard): void {
	if (saveAgainNow(board)) askForBoard(boardId);
	else setTimeout(() => askForBoard(boardId), REJOIN_WINDOW_MS);
}

/** Whose unsaved changes a board holds: on another server the same room name is another board. */
const boardOwners = new Map<string, string>();

function boardOwner(): string {
	const user = get(currentUser);
	return `${getServerUrl()} ${user?.dbUserId ?? user?.id ?? ''}`;
}

function forgetBoard(boardId: string): void {
	boardStore.forget(boardId);
	clearRasterLayerCache(boardId);
}

const allSaved = (boardId: string): boolean => !boardStore.hasUnsaved(boardId) && !hasUnstoredPaint(boardId);

/** Boards somebody left with something on them that the server does not take. It is there when they come back, and gone with the page. */
const leftBehind = new Set<string>();

function askForLeftBehind(event: BeforeUnloadEvent): void {
	if ([...leftBehind].some((boardId) => boardStore.wouldLose(boardId) || hasUnstoredPaint(boardId))) event.preventDefault();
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
	leftBehind.delete(boardId);
	if (boardOwners.has(boardId) && boardOwners.get(boardId) !== owner) forgetBoard(boardId);
	boardOwners.set(boardId, owner);
	boardStore.setBoardId(boardId);
	boardSyncReady.set(false);
	boardSyncError.set(null);
	boardRefused.set(null);
	boardFill.set(0);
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

	const board: OpenBoard = {
		joined: false, left: false, end, sent: boardStore.hasUnsaved(boardId) ? before?.sent ?? null : null, changes: false, live: 0, asked: 0, askedAt: 0,
		limit: BOARD_BYTES, size: 0, full: false, write: true, checked: false, refused: null, conflicts: []
	};
	openBoards.set(boardId, board);
	/** Nobody has seen what was done here since the server last gave the board. */
	let away = true;
	/** What the server has is here now. */
	const taken = () => {
		// What others drew and nobody saved must not take the room of what is.
		if (board.changes && boardStore.bytes(boardId) > board.limit) boardStore.dropHeard(boardId);
		if (!boardStore.hasUnsaved(boardId)) {
			// What the server has it can keep. And nothing is left here that it does not take.
			board.limit = Math.max(board.limit, boardStore.bytes(boardId));
			refuse(board, null);
		}
		fits(boardId, board);
		confirmPaint(boardId);
	};
	/** The board as the server has it. */
	const take = (document: WhiteboardDocument) => {
		const both = boardStore.takeDocument(document, boardId, away, undefined, unstoredPaint(boardId));
		taken();
		return both;
	};
	/** Somebody else saved, and `run` takes that on. */
	const takeOthers = (run: () => void) => {
		const rules = JSON.stringify(get(policy));
		run();
		if (board.left) void savePaint();
		// Whoever could only look may be able to draw now. Only the server knows.
		else if (!board.write && JSON.stringify(get(policy)) !== rules) askForBoard(boardId);
	};
	/** Something the server said did not arrive, so it is asked for the board. */
	const missed = () => {
		// The answer can get lost as well.
		if (board.asked === 0 || Date.now() - board.askedAt > 2 * answerTime(boardId)) askForBoard(boardId);
	};
	/** What was painted is stored first. Then it is on the board, which is saved like the rest. */
	const savePaint = () => commitUnsentLayers(boardId, board.left).then(() => {
		if (!board.left || !board.joined || openBoards.get(boardId) !== board) return;
		if (allSaved(boardId)) end();
		else flushSnapshotSave(boardId);
	});

	const onBoard = (payload: WhiteboardJoinedPayload) => {
		if (payload.boardId !== boardId) return;
		if (board.left && boardOwner() !== owner) {
			end();
			forgetBoard(boardId);
			return;
		}
		board.asked = Math.max(0, board.asked - 1);
		// The server leaves out what moves too fast and does not say so. All that went out before this answer is done with.
		board.live = 0;
		// The board as it was before the last save. It brings nothing new, and what was changed back here since
		// would be taken for saved. Asked for before that save, it does not even say that the server lacks it.
		const earlier = board.sent?.document.version === payload.document.version;
		if (earlier && board.sent!.wait && board.sent!.before > 0) {
			board.sent!.before -= 1;
			return;
		}
		// The save is in it, and its answer was lost or is still on the way. Without this it would be sent again, and again.
		// So is one the server said it took: what it did not keep of it is not sent once more.
		if (!earlier && board.sent && (payload.document.version >= (board.sent.taken ?? Infinity) || boardStore.sameBoards(payload.document, board.sent.document))) {
			boardStore.confirmSaved(boardId, payload.document, board.sent.through);
		}
		const capability = typeof payload.capability === 'object' ? payload.capability : null;
		board.changes = capability?.changes === true;
		if (typeof capability?.maxBytes === 'number') board.limit = capability.maxBytes;
		const both = earlier ? 0 : take(payload.document);
		const canWrite = !capability || capability.write;
		board.joined = true;
		board.write = canWrite;
		if (!canWrite) board.checked = false;
		stopWaiting(board);
		if (!earlier) board.sent = null;
		away = false;
		refuse(board, canWrite || !boardStore.wouldLose(boardId) ? null : 'READ_ONLY');
		if (canWrite) flushSnapshotSave(boardId);
		if (openBoards.get(boardId) !== board) return;
		if (board.left) {
			if (!canWrite || allSaved(boardId)) end();
			else void savePaint();
			return;
		}
		if (canWrite) void savePaint();
		if (!hasHydratedFromSnapshot) {
			hasHydratedFromSnapshot = true;
			handlers.onReady?.();
		}
		boardFlowRuns.set(canWrite && capability?.flowRuns === true);
		boardSyncReady.set(true);
		boardSyncError.set(canWrite ? null : 'READ_ONLY');
		if (both > 0) handlers.onKeptBoth?.(both);
	};

	// Subscribe to remote events
	const unsubEvents = subscribeWhiteboardEvents({
		onJoined: onBoard,
		onLeft: (payload) => {
			if (payload.boardId !== boardId || board.left) return;
			boardSyncReady.set(false);
		},
		onSnapshot: (payload) => {
			if (payload.boardId !== boardId || !board.joined) return;
			takeOthers(() => take(payload.document));
		},
		onSaved: (payload) => {
			if (payload.boardId !== boardId || !board.joined) return;
			takeOthers(() => {
				if (boardStore.takeChange(payload.change, payload.version, boardId)) taken();
				else if (payload.version > boardStore.version(boardId)) missed();
			});
		},
		onLeftOut: (payload) => {
			// It comes with the saved board.
			if (payload.boardId === boardId) board.live = Math.max(0, board.live - 1);
		},
		onPatch: (payload) => {
			// After leaving, the store shows another board; the saved one brings what others draw.
			if (payload.boardId !== boardId || board.left) return;
			const moved = (payload.patch as { op?: string } | undefined)?.op === 'update' && plenty(board, bytesOf(payload.patch));
			if (boardStore.tryOut(() => applyRemotePatch(payload), () => moved || mayStay(boardId, board))) handlers.onRemotePatch?.(payload);
			else fits(boardId, board);
		},
		onCursor: (payload) => {
			if (payload.boardId !== boardId || board.left) return;
			handlers.onRemoteCursor?.(payload);
		},
		onPresence: (payload) => {
			if (payload.boardId !== boardId || board.left) return;
			handlers.onPresence?.(payload);
		},
		onAck: (payload: WhiteboardAckPayload) => {
			if (payload.boardId && payload.boardId !== boardId) return;
			if (typeof payload.version === 'number' && !board.changes) {
				boardStore.setVersion(payload.version, boardId);
			}
			if ((payload.patchId as string | null) !== null) board.live = Math.max(0, board.live - 1);
			if (board.changes) {
				if (!payload.saveId || payload.saveId !== board.sent?.id) {
					// What others save is said before an answer that counts it. So here something is missing.
					if (board.joined && payload.version > boardStore.version(boardId)) missed();
					return;
				}
				stopWaiting(board);
				if (payload.differs || !boardStore.confirmChange(boardId, board.sent.change!, payload.version, board.sent.through)) {
					// The board says what the server made of it.
					board.sent.taken = payload.version;
					awaitAnswer(boardId, board);
					askForBoard(boardId);
					return;
				}
				saveForOthers(boardId, board);
			} else {
				// The answer to a save names no patch; that to a patch has at least an empty name. The server counts up by one with each save.
				if ((payload.patchId as string | null) !== null || !board.sent || payload.version !== board.sent.document.version + 1) return;
				stopWaiting(board);
				if (board.sent.again) {
					// It does not say which of them it took. The board does.
					awaitAnswer(boardId, board);
					askForBoard(boardId);
					return;
				}
				boardStore.confirmSaved(boardId, board.sent.document, board.sent.through);
			}
			confirmPaint(boardId);
			board.sent = null;
			board.checked = false;
			if (board.refused) {
				refuse(board, null);
				boardSyncError.set(null);
			}
			if (board.left) {
				if (boardStore.hasUnsaved(boardId)) flushSnapshotSave(boardId);
				else void savePaint();
			} else if (boardStore.hasUnsaved(boardId) && !snapshotTimers.has(boardId)) {
				scheduleSnapshotSave(boardId);
			}
		},
		onError: (payload) => {
			// An error without a board is that of a pointer. A save of which there were too many at once is made again by boardSocket.ts.
			if (payload.boardId !== boardId) return;
			// The answer to a save that is no longer waited for.
			if (payload.saveId && payload.saveId !== board.sent?.id) return;
			if (payload.code === 'RATE_LIMITED') {
				if (!payload.saveId) return;
				stopWaiting(board);
				board.sent = null;
				scheduleSnapshotSave(boardId);
				return;
			}
			// The first two are about a save. Any other can be about a live change, and the save under way is still waited for.
			if (payload.saveId) stopWaiting(board);
			else if (board.live && (board.changes || !['VERSION_CONFLICT', 'PAYLOAD_TOO_LARGE'].includes(payload.code))) board.live -= 1;
			else if (!board.changes) stopWaiting(board);
			if (payload.saveId && payload.code === 'VERSION_CONFLICT' && boardStore.version(boardId) > board.sent!.document.version) {
				// Somebody else changed the same thing first. That came before this answer, and this person's is on top of it already.
				board.sent = null;
				if (saveAgainNow(board)) flushSnapshotSave(boardId);
				else scheduleSnapshotSave(boardId);
			} else if (payload.code === 'VERSION_CONFLICT') {
				// Somebody else saved first. Theirs comes with the join, and this person's is saved on top.
				clearPendingUpdates(boardId);
				cancelSnapshotSave(boardId);
				if (payload.saveId) board.sent = null;
				rejoinAfterConflict(boardId, board);
			} else if (payload.code === 'PAYLOAD_TOO_LARGE' && (payload.saveId || !board.changes)) {
				// Only a save is ever that large. The server says how much it keeps. If that much is not on this page, it counts in another way.
				const most = payload.maxBytes ?? board.limit;
				if (board.sent) board.limit = boardStore.bytes(boardId) > most ? most : Math.min(most, bytesOf(board.sent.document) - 1);
				board.sent = null;
				if (!fits(boardId, board) && board.left) return end();
			} else if (payload.code === 'READ_ONLY' && board.joined && board.write && (!board.checked || board.asked)) {
				// The server says this as well when the rules of the board have changed while a save was under way.
				// So it is asked for the board, which says who may draw on it now.
				clearPendingUpdates(boardId);
				cancelSnapshotSave(boardId);
				if (!board.checked) askForBoard(boardId);
				board.checked = true;
				return;
			} else {
				// Refused: a save, or a live change, and then a save is refused as well. It stays here and goes with the next change.
				if (board.left) return end();
				const unsaved = board.joined && boardStore.hasUnsaved(boardId);
				// It just said that this person may draw, so it is something else.
				const code = payload.code === 'READ_ONLY' && board.joined && board.write ? 'FAILED' : payload.code;
				if (unsaved && boardStore.wouldLose(boardId)) {
					refuse(board, code);
					if (FOR_NOW.includes(code)) board.later = setTimeout(() => tryBoardAgain(boardId), LATER_MS);
				}
				if (!unsaved || ['DESKTOP_REQUIRED', 'READ_ONLY'].includes(code)) boardSyncError.set(code);
			}
			if (!board.left) handlers.onError?.(payload);
		},
		onDisconnect: () => {
			// Until a fresh whiteboard:joined brings the board nothing is sent. What is drawn
			// here meanwhile stays in the store and is saved on top of it.
			clearPendingUpdates(boardId);
			if (board.joined) boardStore.told(boardId);
			board.joined = false;
			stopWaiting(board);
			board.sent = null;
			board.live = board.asked = 0;
			board.checked = false;
			refuse(board, null);
			away = true;
			if (!board.left) boardSyncReady.set(false);
		}
	});

	// Wire patch listener so boardStore mutations emit patches.
	// 'replace' names no single change; the others get it with the saved board.
	setPatchListener((type, payload) => {
		scheduleSnapshotSave(boardId);
		passOn(type, payload);
		// What was refused is erased again: there is nothing left to say about it.
		if (board.refused && !boardStore.wouldLose(boardId)) refuse(board, null);
	}, () => shared(boardId, board));
	function passOn(type: string, payload: unknown): void {
		// What moves is looked at once for all of it, when it is sent.
		if (type === 'update' ? !board.joined : !shared(boardId, board)) return;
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
		}
	}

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
		// Without a connection, behind a save that is still on its way, or not taken by the server: closing the page would lose it.
		const held = !board.joined || !!board.sent?.wait || !!board.refused || !fits(boardId, board);
		flushSnapshotSave(boardId);
		if ((held && boardStore.hasUnsaved(boardId)) || hasUnstoredPaint(boardId)) event.preventDefault();
	};
	document.addEventListener('visibilitychange', onVisChange);
	window.addEventListener('beforeunload', onBeforeUnload);

	function end(): void {
		openBoards.delete(boardId);
		stopWaiting(board);
		clearTimeout(board.forOthers);
		clearTimeout(board.later);
		unsubDirty();
		cancelSnapshotSave(boardId);
		clearPendingUpdates(boardId);
		unsubEvents();
		leaveWhiteboard(boardId);
		document.removeEventListener('visibilitychange', onVisChange);
		window.removeEventListener('beforeunload', onBeforeUnload);
		if (allSaved(boardId)) return boardStore.forget(boardId, true);
		leftBehind.add(boardId);
		window.addEventListener('beforeunload', askForLeftBehind);
	}

	return {
		destroy() {
			// The board was opened a second time, and that one goes on.
			if (openBoards.get(boardId) !== board) return;
			flushSnapshotSave(boardId);
			setPatchListener(null);
			unsubDirty();
			board.left = true;
			if (allSaved(boardId)) end();
			else {
				// Whoever clears the board on screen after this does not clear what is still to be saved.
				boardStore.setBoardId('');
				void savePaint();
			}
			boardSyncReady.set(false);
			boardSyncError.set(null);
			boardRefused.set(null);
			boardFill.set(0);
		}
	};
}
