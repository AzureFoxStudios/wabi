import { writable, readable, get } from 'svelte/store';
import {
	DEFAULT_WHITEBOARD_POLICY,
	type WhiteboardDocument,
	type WhiteboardLayer,
	type WhiteboardMeta,
	type WhiteboardPolicy,
	type WhiteboardViewport
} from './boardTypes';
import type { BoardElement } from './elementTypes';
import { DEFAULT_STYLE, fromTransportElement, generateElementId, toTransportElement } from './elementTypes';
import {
	cloneWhiteboardLayers,
	createDefaultWhiteboardLayer,
	DEFAULT_WHITEBOARD_LAYER_ID,
	goesOnFrom,
	layerToDrawOn,
	normalizeWhiteboardLayers,
	onSavedPicture,
	resolveWhiteboardLayerId,
	sortWhiteboardLayers
} from './layers';
import {
	cloneElements,
	buildBoardStateFromDocument,
	normalizeElements,
	canTake,
	remember,
	stepOf,
	takeStep,
	withStep,
	type BoardDocument,
	type PaintedStep,
	type Step,
	type Way,
	heldByLock,
	paintedSince
} from './boardUndo';
import { changedFields, confirmOwn, differences, eraseAgain, mergeOwn, noteErased, noteOthers, noteOwn, pick, sameAsBefore, stillTold, tellOwn, thing, withHeard, wouldLose as losesOwn, type Difference, type Erased, type OwnChanges, type SharedBoard, type Thing } from './boardOwn';
import { applyChange, changeOfThing, fieldsOf, keysOf, type BoardChange, type ThingChange } from './boardChange';
import { bytesOf, bytesOfList, bytesOfOne } from './boardSize';
import * as elemOps from './boardElements';
import * as layerOps from './boardLayerOps';
import * as selOps from './boardSelection';
import * as vpOps from './boardViewport';
import type { WhiteboardViewport as VpType } from './boardViewport';

export type ToolType = 'select' | 'pen' | 'line' | 'rect' | 'ellipse' | 'arrow' | 'text' | 'flow' | 'eraser' | 'pan';

export interface BoardStyle {
	strokeColor: string;
	strokeWidth: number;
	fillColor: string;
	opacity: number;
	hardness: number;
	fontSize: number;
	fontFamily: string;
	fontId?: string;
	strokeDash?: number[];
	borderRadius?: number;
}

export interface BoardState {
	boardId: string;
	version: number;
	policy: WhiteboardPolicy;
	meta: WhiteboardMeta;
	elements: BoardElement[];
	layers: WhiteboardLayer[];
	viewport: WhiteboardViewport;
	activeTool: ToolType;
	activeLayerId: string;
	style: BoardStyle;
	selection: Set<string>;
	/** What this person did here and can take back, and what they took back. */
	undoStack: Step[];
	redoStack: Step[];
	/** Something here is not confirmed by the server; `own` says what. */
	isDirty: boolean;
	own: OwnChanges;
	erased: Erased;
	/** Counts this person's changes, so that a confirmed save says which of them it held. */
	ownAt: number;
	/** The layers of the saved board this one goes on from, which is that of `version`. */
	saved: WhiteboardLayer[];
	/** Paint layers that were in a saved board and are not in this one, as they were last. Somebody can take back that they went. */
	savedBefore: WhiteboardLayer[];
	/** That saved board itself, as the server has it. A save says what is different from it. */
	server: WhiteboardDocument | null;
	/** What others changed live and nobody has saved yet, and when it was heard last. */
	heard: Map<string, number>;
	/** The server has given this board. From then on the view, the layer drawn on and the selection are this person's. */
	opened: boolean;
	/** Somebody else erased the layer this person drew on, so they were put on another one. */
	putOff: { from: string; to: string } | null;
	canvasBgColor?: string;
}

export type { BoardDocument } from './boardUndo';

function defaultState(): BoardState {
	const now = Date.now();
	const layer = createDefaultWhiteboardLayer(now);
	return {
		boardId: '',
		version: 0,
		policy: { ...DEFAULT_WHITEBOARD_POLICY },
		meta: { updatedAt: 0, updatedBy: 0 },
		elements: [],
		layers: [layer],
		viewport: { x: 0, y: 0, zoom: 1 },
		activeTool: 'pen',
		activeLayerId: layer.id,
		style: { ...DEFAULT_STYLE },
		selection: new Set(),
		undoStack: [],
		redoStack: [],
		isDirty: false,
		own: new Map(),
		erased: new Map(),
		ownAt: 0,
		saved: [],
		savedBefore: [],
		server: null,
		heard: new Map(),
		opened: false,
		putOff: null,
		canvasBgColor: '#e6e6e6'
	};
}

const _boards = new Map<string, ReturnType<typeof writable<BoardState>>>();
/** Where this person was on a board they left and, for the last one, what they can take back there. */
const _places = new Map<string, Pick<BoardState, 'viewport' | 'activeLayerId' | 'undoStack' | 'redoStack' | 'savedBefore'>>();
let _activeBoardId = '';
const activeBoardStore = writable<ReturnType<typeof writable<BoardState>>>(getStore(_activeBoardId));

function getStore(id: string): ReturnType<typeof writable<BoardState>> {
	if (!_boards.has(id)) {
		_boards.set(id, writable<BoardState>({ ...defaultState(), boardId: id }));
	}
	return _boards.get(id)!;
}

function activeStore(): ReturnType<typeof writable<BoardState>> {
	return get(activeBoardStore);
}

function subscribeActiveStore(run: (value: BoardState) => void): () => void {
	let innerUnsub = activeStore().subscribe(run);
	const outerUnsub = activeBoardStore.subscribe((store) => {
		innerUnsub();
		innerUnsub = store.subscribe(run);
	});
	return () => {
		innerUnsub();
		outerUnsub();
	};
}

function deriveActiveStore<T>(selector: (state: BoardState) => T) {
	return readable(selector(get(activeStore())), (set) => subscribeActiveStore((state) => set(selector(state))));
}

type PatchType = 'create' | 'update' | 'delete' | 'reorder' | 'replace' | 'layer:create' | 'layer:update' | 'layer:delete' | 'layer:reorder';
type PatchListener = (type: PatchType, payload: unknown) => void;
const _patchListeners = new Map<string, PatchListener>();

let _live = (): boolean => true;

/** `live`: whether others are shown each change at once. */
export function setPatchListener(fn: PatchListener | null, live = (): boolean => true): void {
	if (fn) _live = live;
	if (_activeBoardId) {
		if (fn) _patchListeners.set(_activeBoardId, fn);
		else _patchListeners.delete(_activeBoardId);
	}
}

/** What is told while a change is still being made waits here until the board has it. */
let _telling: Array<[PatchType, unknown]> | null = null;

function notifyPatch(type: PatchType, payload: unknown): void {
	if (_telling) _telling.push([type, payload]);
	else _patchListeners.get(_activeBoardId)?.(type, payload);
}

function toState(s: BoardState): elemOps.BoardState & layerOps.BoardState & selOps.BoardState & vpOps.BoardState {
	return s as elemOps.BoardState & layerOps.BoardState & selOps.BoardState & vpOps.BoardState;
}

function fromState(s: BoardState, partial: Partial<BoardState>): BoardState {
	return { ...s, ...partial };
}

let _oneStep = false;

/**
 * A change this person makes. It is kept apart until the server has confirmed it. It is a step to take back, or `more`
 * of the last one, or `none`.
 */
function change(make: (s: BoardState) => BoardState, history: 'step' | 'more' | 'none' = 'step', store = activeStore()): void {
	if (history !== 'none' && get(lookOnly)) return;
	const before = _telling, told: Array<[PatchType, unknown]> = [];
	_telling = told;
	try {
		store.update((s) => {
			const next = make(s), changes = differences(s, next);
			const own = noteOwn(s.own, s, next, s.ownAt + 1, changes);
			const steps = history !== 'none' && changes.length > 0 && { undoStack: remember(s, changes, _oneStep || history === 'more'), redoStack: [] };
			return next === s ? s : { ...next, ...steps, own, erased: noteErased(s.erased, own, changes, s.server), ownAt: s.ownAt + 1, isDirty: own.size > 0 };
		});
	} finally {
		_telling = before;
	}
	for (const [type, payload] of told) notifyPatch(type, payload);
}

/** This person may look at the board on screen and no more. Whatever would change it does nothing then; the server would refuse it. */
export const lookOnly = writable(false);

const historyOf = ({ recordHistory = true }: { recordHistory?: boolean }) => recordHistory ? 'step' : 'more';

function loadDocument(doc: BoardDocument): void {
	const state = buildBoardStateFromDocument({
		...doc,
		viewport: doc.viewport || { x: 0, y: 0, zoom: 1 }
	});
	activeStore().update((s) => ({ ...s, ...state, own: new Map(), erased: new Map(), viewport: state.viewport || { x: 0, y: 0, zoom: 1 } } as BoardState));
}

/** Show this board and nothing else. */
function setDocument(doc: WhiteboardDocument): void {
	activeStore().update((s) => ({ ...s, own: new Map(), erased: new Map() }));
	takeDocument(doc);
}

/** The layer this person draws on. While the board is still on its way: the one of the last visit, unless they took another. */
function ownLayer(boardId: string, s: BoardState): string {
	return s.opened || s.activeLayerId !== DEFAULT_WHITEBOARD_LAYER_ID ? s.activeLayerId : _places.get(boardId)?.activeLayerId ?? '';
}

/** Where whoever saved a board looked: where it opens. */
function leftAt(doc: WhiteboardDocument): WhiteboardViewport {
	const { x, y, zoom } = doc.viewport ?? {};
	return { x: Number.isFinite(x) ? x! : 0, y: Number.isFinite(y) ? y! : 0, zoom: Number.isFinite(zoom) ? zoom! : 1 };
}

/**
 * What everybody shares of a saved board. What lies on a layer that is not there stays on that one: its maker may not have
 * saved it yet, or somebody deleted it and takes that back. Until then it is drawn under everything.
 */
function sharedIn(doc: WhiteboardDocument): SharedBoard {
	const layers = normalizeWhiteboardLayers(doc.layers || [], [createDefaultWhiteboardLayer()]);
	return {
		elements: (doc.elements || []).map(fromTransportElement).flatMap((one) => one.layerId ? cloneElements([one]) : normalizeElements([one], layers)),
		layers,
		canvasBgColor: typeof doc.canvasBgColor === 'string' && doc.canvasBgColor ? doc.canvasBgColor : '#e6e6e6',
		policy: doc.policy ? { ...doc.policy } : { ...DEFAULT_WHITEBOARD_POLICY }
	};
}

/**
 * What is known of others' layers that nobody has saved and on which this person did something: drew, `painted`, or changed
 * the layer. It is not forgotten when the board comes anew.
 */
function underOwn(s: BoardState, painted: string[]): BoardState['heard'] {
	const used = new Set([...painted, ...s.elements.filter(({ id }) => s.own.has(`elements:${id}`)).map(({ layerId }) => layerId)].map((id) => `layers:${id}`));
	return new Map([...s.heard].filter(([key]) => used.has(key) || (key.startsWith('layers:') && s.own.has(key))));
}

function gonePaint({ saved, savedBefore }: Pick<BoardState, 'saved' | 'savedBefore'>, now: WhiteboardLayer[]): WhiteboardLayer[] {
	const known = new Map([...savedBefore, ...saved].filter(({ assetId }) => assetId).map((layer) => [layer.id, layer]));
	for (const { id } of now) known.delete(id);
	return [...known.values()];
}

/** Whether everybody would see the same on both. */
const sameBoards = (one: WhiteboardDocument, other: WhiteboardDocument): boolean => !differences(sharedIn(one), sharedIn(other)).length;

/**
 * The board as the server has it. What this person did and the server has not confirmed is put back
 * on. `away`: the connection was gone, so the others did not see it. The answer is how many things
 * both had changed, of which both versions are now there. `painted`: layers with strokes that are not stored yet.
 * Where this person looks, their layer and what they selected stay: the board says that of whoever saved it.
 */
function takeDocument(doc: WhiteboardDocument, boardId = _activeBoardId, away = false, unsavedOfOthers?: BoardState['heard'], painted: string[] = []): number {
	let both = 0;
	getStore(boardId).update((s) => {
		const sameBoard = s.boardId === (doc.boardId || s.boardId), known = new Set((doc.layers ?? []).map(({ id }) => `layers:${id}`));
		const heard = unsavedOfOthers ?? new Map(sameBoard ? [...underOwn(s, painted)].filter(([key]) => !known.has(key)) : []);
		const saved = sharedIn(doc), theirLayers = saved.layers;
		const { own: mine, erased } = sameBoard ? eraseAgain(s.own, s.erased, saved, s.ownAt + 1) : { own: s.own, erased: new Map() };
		const theirs = withHeard(saved, heard.keys(), mine, s), unsaved = sameBoard && mine.size > 0;
		const merged = unsaved ? mergeOwn(mine, s, theirs, away, generateElementId) : { ...theirs, both: 0 };
		both = merged.both;
		const layers = normalizeWhiteboardLayers(merged.layers, theirLayers);
		// Whoever comes back is where they were, and whoever drew before the board had arrived stays there.
		const stays = unsaved || (sameBoard && s.opened) || _places.has(boardId);
		const layer = (sameBoard && ownLayer(boardId, s)) || (unsaved ? s.activeLayerId : '');
		const drawn = layerToDrawOn(layers, layer, doc.activeLayerId);
		// Until the board arrives there is a layer to draw on that it may not have.
		const nowhere = !s.opened && !layers.some(({ id }) => id === DEFAULT_WHITEBOARD_LAYER_ID);
		const elements = cloneElements(merged.elements).map((one) => nowhere && one.layerId === DEFAULT_WHITEBOARD_LAYER_ID && s.own.has(`elements:${one.id}`) ? { ...one, layerId: drawn } : one);
		const { canvasBgColor, policy } = merged;
		const now = { elements, layers, canvasBgColor, policy };
		const left: OwnChanges = unsaved ? stillTold(mine, s, now, noteOwn(new Map(), theirs, now, s.ownAt + 1), !away) : new Map();
		const own = unsavedOfOthers ? sameAsBefore(left, mine, s, now) : left;
		showPictures(boardId, layers);
		const place = _places.get(boardId), { undoStack = [], redoStack = [], savedBefore = [] } = place ?? {};
		if (place) _places.set(boardId, { ...place, undoStack: [], redoStack: [], savedBefore: [] });
		return {
			...s,
			opened: true,
			boardId: doc.boardId || s.boardId,
			version: typeof doc.version === 'number' ? doc.version : 0,
			policy,
			meta: doc.meta ? { ...doc.meta } : { updatedAt: 0, updatedBy: 0 },
			canvasBgColor,
			elements,
			layers,
			...(sameBoard && s.opened ? drawsOn(s, layers, drawn) : { activeLayerId: drawn, putOff: null }),
			viewport: stays ? s.viewport : leftAt(doc),
			selection: new Set<string>(sameBoard ? elements.filter((one) => s.selection.has(one.id)).map((one) => one.id) : []),
			// The same board as others left it: this person's own steps can still be taken back.
			undoStack: sameBoard ? [...undoStack, ...s.undoStack] : [],
			redoStack: sameBoard ? [...(s.undoStack.length ? [] : redoStack), ...s.redoStack] : [],
			own,
			erased,
			ownAt: s.ownAt + 1,
			saved: theirLayers,
			savedBefore: sameBoard ? gonePaint({ ...s, savedBefore: [...savedBefore, ...s.savedBefore] }, theirLayers) : [],
			server: doc,
			heard,
			isDirty: own.size > 0
		};
	});
	return both;
}

/**
 * The layer this person draws on, after others changed the board. Whoever was put on another one because theirs was erased
 * is on it again when it comes back, unless they picked one meanwhile.
 */
function drawsOn({ activeLayerId: was, putOff }: BoardState, layers: WhiteboardLayer[], next: string): Pick<BoardState, 'activeLayerId' | 'putOff'> {
	const there = (id: string) => layers.some((layer) => layer.id === id), from = putOff?.to === was ? putOff.from : was;
	if (there(from)) return { activeLayerId: from === was ? next : from, putOff: null };
	return { activeLayerId: next, putOff: { from, to: next } };
}

const without = (heard: BoardState['heard'], keys: string[]): BoardState['heard'] => {
	const next = new Map(heard);
	for (const key of keys) next.delete(key);
	return next;
};

/**
 * Somebody else saved this change, and the board has this version with it. Everything it is about is then here as the
 * server has it. False when it does not go on from the board as it was last saved, and nothing is done: something is missing.
 */
function takeChange(change: BoardChange, version: number, boardId = _activeBoardId): boolean {
	const s = get(getStore(boardId)), next = s.server?.version === version - 1 ? applyChange(s.server, change, version) : null;
	if (next) takeDocument(next, boardId, false, without(s.heard, keysOf(change)));
	return !!next;
}

/** What somebody else changed and did not save within this time is saved from here: their page may be gone. */
export const SAVED_BY_THEMSELVES_MS = 10_000;

const lateOnes = (s: BoardState): string[] =>
	[...s.heard].filter(([key, since]) => !s.own.has(key) && Date.now() - since >= SAVED_BY_THEMSELVES_MS).map(([key]) => key);

/** How much others did that nobody has saved yet: all of it, and that which has been waiting for too long. */
function unsavedOfOthers(boardId = _activeBoardId): { all: number; late: number } {
	const s = get(getStore(boardId));
	return { all: s.heard.size, late: lateOnes(s).length };
}

/** The board as it is saved, with what this person did and without what others have not saved. */
function dropHeard(boardId = _activeBoardId): void {
	const { heard, server } = get(getStore(boardId));
	if (heard.size && server) takeDocument(server, boardId, false, new Map());
}

/**
 * What to save: how each thing this person touched is now, compared with the saved board, and layers the app itself put in
 * order. What is back as it was is said as well when others, or the server by a save whose answer never came, can have it
 * differently. What others changed is theirs to save, unless it has been waiting for too long. Null if this board never
 * came from a server.
 */
function changeToSave(boardId = _activeBoardId): BoardChange | null {
	const s = get(getStore(boardId)), { server } = s;
	if (!server) return null;
	const late = lateOnes(s), change: BoardChange = {};
	const laidOn = new Map(s.elements.map(({ id, layerId }) => [id, layerId]));
	const byId = (list: Array<{ id?: string }>) => new Map(list.map((one): [string, Thing] => [one.id ?? '', one as Thing]));
	for (const list of ['elements', 'layers'] as const) {
		const was = byId(server[list] ?? []), now = byId(s[list]);
		const touched = new Set([...s.own.keys(), ...late].filter((key) => key.startsWith(`${list}:`)).map((key) => key.slice(list.length + 1)));
		// The layer somebody else has just made goes along with what lies on it. Without it that would lie somewhere else for everybody.
		if (list === 'layers') for (const { id } of change.elements ?? []) {
			const layer = laidOn.get(id);
			if (layer && !was.has(layer) && now.has(layer)) touched.add(layer);
		}
		if (list === 'layers') for (const [id, one] of now) {
			if (!id || touched.has(id) || s.heard.has(`layers:${id}`)) continue;
			const before = was.get(id);
			if (!before || changedFields(before, one).length) touched.add(id);
		}
		const things = [...touched].map((id): ThingChange =>
			changeOfThing(id, was.get(id) ?? null, now.get(id) ?? null, s.own.get(`${list}:${id}`)?.told?.map(({ is }) => is)));
		if (things.length) change[list] = things;
	}
	const { canvasBgColor, policy, activeLayerId, viewport, updatedAt } = snapshot(s, []);
	// The colour only when somebody chose one: everybody sees the same without, and another one may be on its way.
	const board = { ...(s.own.has('board') ? { canvasBgColor, policy } : {}), activeLayerId, viewport, updatedAt } as unknown as Thing;
	const { set, unset } = fieldsOf(pick(server, Object.keys(board)), board);
	if (updatedAt !== server.updatedAt) set.updatedAt = updatedAt;
	if (unset || Object.keys(set).length) change.board = { ...(Object.keys(set).length ? { set } : {}), ...(unset ? { unset } : {}) };
	// As it arrives there.
	return JSON.parse(JSON.stringify(change));
}

/** Paint layers are pictures, which come on screen when they are here. */
function showPictures(boardId: string, layers: WhiteboardLayer[]): void {
	for (const layer of layers) {
		if (layer.mode === 'raster') void import('./rasterLayers').then(({ hydrateRasterLayer }) => hydrateRasterLayer(boardId, layer)).catch(() => undefined);
	}
}

function reset(): void {
	activeStore().set(defaultState());
}

/** `left`: only for now. When this person comes back they are where they were. */
function forget(boardId: string, left = false): void {
	const s = get(getStore(boardId));
	if (!left) _places.delete(boardId);
	else if (s.opened || _places.has(boardId)) {
		const { viewport, undoStack, redoStack, savedBefore } = s.opened ? { ...s, savedBefore: gonePaint(s, []) } : { ..._places.get(boardId)!, viewport: s.viewport };
		for (const [id, place] of _places) _places.set(id, { ...place, undoStack: [], redoStack: [], savedBefore: [] });
		_places.set(boardId, { viewport, activeLayerId: ownLayer(boardId, s), undoStack, redoStack, savedBefore });
	}
	getStore(boardId).set({ ...defaultState(), boardId });
}

function setBoardId(id: string): void {
	_activeBoardId = id;
	activeBoardStore.set(getStore(id));
	activeStore().update((s) => ({
		...s,
		boardId: id,
		layers: s.layers.length > 0 ? s.layers : [createDefaultWhiteboardLayer()],
		activeLayerId: resolveWhiteboardLayerId(s.layers.length > 0 ? s.layers : [createDefaultWhiteboardLayer()], s.activeLayerId),
		// Whoever comes back looks where they did, also while the board is still on its way.
		viewport: s.opened || s.own.size > 0 ? s.viewport : _places.get(id)?.viewport ?? s.viewport
	}));
}

function setTool(tool: ToolType): void {
	activeStore().update((s) => ({ ...s, activeTool: tool }));
}

function setStyle(partial: Partial<BoardStyle>): void {
	activeStore().update((s) => ({ ...s, style: { ...s.style, ...partial } }));
}

function setCanvasBgColor(color: string | undefined): void {
	change((s) => ({ ...s, canvasBgColor: color }));
	notifyPatch('replace', { document: null });
}

function setWhiteboardPolicy(policy: WhiteboardPolicy): void {
	change((s) => ({ ...s, policy: { ...policy } }), 'none');
	notifyPatch('replace', { document: null });
}

/** Changes with `recordHistory: false` that follow, like those of a drag, are one step. */
function pushHistoryCheckpoint(): void {
	if (get(lookOnly)) return;
	activeStore().update((s) => ({ ...s, undoStack: remember(s, []) }));
}

/** Everything `run` changes is one step to take back. */
function asOneStep(run: () => void): void {
	pushHistoryCheckpoint();
	_oneStep = true;
	try {
		run();
	} finally {
		_oneStep = false;
	}
}

function addElement(el: BoardElement): void {
	change((s) => fromState(s, elemOps.addElement(toState(s), el, notifyPatch)));
}

/** A ready-made flow map: one step to take back. */
function addFlowMap(els: BoardElement[]): void {
	change((s) => fromState(s, elemOps.addFlowMap(toState(s), els, notifyPatch)));
}

/** Put a pasted or dropped element on the layer made for it. Those layers are locked from the start. */
function placeImport(el: BoardElement): void {
	change((s) => fromState(s, elemOps.addElement(toState(s), el, notifyPatch, true)));
}

function updateElement(id: string, partial: Partial<BoardElement>, options: elemOps.UpdateElementOptions = {}): void {
	change((s) => fromState(s, elemOps.updateElement(toState(s), id, partial, options, notifyPatch)), historyOf(options));
}

function updateElementsBatch(entries: Array<{ id: string; partial: Partial<BoardElement> }>, options: elemOps.UpdateElementOptions = {}): void {
	if (entries.length === 0) return;
	change((s) => fromState(s, elemOps.updateElementsBatch(toState(s), entries, options, notifyPatch)), historyOf(options));
}

function deleteElements(ids: string[], options: { recordHistory?: boolean } = {}): void {
	change((s) => fromState(s, elemOps.deleteElements(toState(s), ids, notifyPatch)), historyOf(options));
}

function reorderElement(id: string, dir: 'front' | 'back' | 'forward' | 'backward'): void {
	change((s) => fromState(s, elemOps.reorderElement(toState(s), id, dir, notifyPatch)));
}

function duplicateElements(ids: string[]): void {
	change((s) => fromState(s, elemOps.duplicateElements(toState(s), ids, notifyPatch)));
}

function pasteElements(from: BoardElement[], dx: number, dy: number): void {
	change((s) => fromState(s, elemOps.pasteElements(toState(s), from, dx, dy, notifyPatch)));
}

/** Out of a file, with its layers. The others get it with the next save: one by one it would be sent twice. */
function bringBack({ elements, layers, canvasBgColor }: { elements: BoardElement[]; layers: WhiteboardLayer[]; canvasBgColor?: string }): void {
	change((s) => {
		const all = sortWhiteboardLayers([...s.layers, ...layers]);
		return { ...s, layers: all, elements: [...s.elements, ...normalizeElements(elements, all)], canvasBgColor: canvasBgColor ?? s.canvasBgColor };
	});
	notifyPatch('replace', { document: null });
	showPictures(_activeBoardId, layers);
}

/** A change that came from somebody else. */
function fromOthers(s: BoardState, partial: Partial<BoardState>): BoardState {
	const next = fromState(s, partial), changes = differences(s, next);
	const own = noteOthers(s.own, s, next, changes), heard = new Map(s.heard), erased = new Map(s.erased);
	for (const [key, , is] of changes) {
		heard.set(key, Date.now());
		// Whoever drew it put it back.
		if (is) erased.delete(key);
	}
	return { ...next, ...drawsOn(s, next.layers, next.activeLayerId), own, erased, heard, isDirty: own.size > 0 };
}

function addElementSilent(el: BoardElement): void {
	activeStore().update((s) => fromOthers(s, elemOps.addElementSilent(toState(s), el)));
}

/** All that came at once, like everything somebody drags. */
function updateElementsSilent(entries: Array<{ id: string; partial: Partial<BoardElement> }>): void {
	activeStore().update((s) => fromOthers(s, elemOps.updateElementsSilent(toState(s), entries)));
}

function deleteElementsSilent(ids: string[]): void {
	activeStore().update((s) => fromOthers(s, elemOps.deleteElementsSilent(toState(s), ids)));
}

function ensureLayer(layer: Partial<WhiteboardLayer> & { id?: string; name?: string }): WhiteboardLayer {
	let created: WhiteboardLayer | null = null;
	change((s) => {
		const result = layerOps.ensureLayer(toState(s), layer, notifyPatch);
		created = result.created;
		return fromState(s, result.state);
	});
	return created || createDefaultWhiteboardLayer();
}

function ensureLayerSilent(layer: Partial<WhiteboardLayer> & { id?: string; name?: string }): WhiteboardLayer {
	let created: WhiteboardLayer | null = null;
	activeStore().update((s) => {
		const result = layerOps.ensureLayer(toState(s), layer, null);
		created = result.created;
		return fromOthers(s, result.state);
	});
	if (created) showPictures(_activeBoardId, [created]);
	return created || createDefaultWhiteboardLayer();
}

function addLayer(partial: Partial<WhiteboardLayer>): WhiteboardLayer {
	let created: WhiteboardLayer | null = null;
	change((s) => {
		const result = layerOps.addLayer(toState(s), partial, notifyPatch);
		created = result.created;
		return fromState(s, result.state);
	});
	return created || createDefaultWhiteboardLayer();
}

function addRasterLayer(name = 'Paint'): WhiteboardLayer {
	let created: WhiteboardLayer | null = null;
	change((s) => {
		const result = layerOps.addRasterLayer(toState(s), name, notifyPatch);
		created = result.created;
		return fromState(s, result.state);
	});
	return created || createDefaultWhiteboardLayer();
}

function updateLayer(id: string, partial: Partial<WhiteboardLayer>): void {
	change((s) => fromState(s, layerOps.updateLayer(toState(s), id, partial, notifyPatch)));
}

function updateLayerSilent(id: string, partial: Partial<WhiteboardLayer>): void {
	activeStore().update((s) => {
		// Whoever made this picture did not have the saved one. When it reaches them they put their strokes on that.
		if (partial.holds && !goesOnFrom(partial, s.saved.find((layer) => layer.id === id))) return s;
		return fromOthers(s, layerOps.updateLayerSilent(toState(s), id, partial));
	});
	showPictures(_activeBoardId, get(activeStore()).layers.filter((layer) => layer.id === id));
}

function getLayer(boardId: string, id: string): WhiteboardLayer | undefined {
	return get(getStore(boardId)).layers.find((layer) => layer.id === id);
}

function getSavedLayer(boardId: string, id: string): WhiteboardLayer | undefined {
	return get(getStore(boardId)).saved.find((layer) => layer.id === id);
}

/** What was painted is stored as this picture. The strokes in it are steps of their own. */
function setLayerPicture(boardId: string, id: string, picture: Partial<WhiteboardLayer>): void {
	change((s) => fromState(s, layerOps.updateLayerSilent(toState(s), id, picture)), 'none', getStore(boardId));
	if (boardId === _activeBoardId) notifyPatch('layer:update', { id, changes: picture });
}

function deleteLayer(id: string): void {
	change((s) => fromState(s, layerOps.deleteLayer(toState(s), id, notifyPatch)));
}

function deleteLayerSilent(id: string): void {
	activeStore().update((s) => fromOthers(s, layerOps.deleteLayerSilent(toState(s), id)));
}

function reorderLayer(id: string, dir: 'front' | 'back' | 'forward' | 'backward'): void {
	change((s) => fromState(s, layerOps.reorderLayer(toState(s), id, dir, notifyPatch)));
}

function moveLayerToIndex(id: string, targetIndex: number): void {
	change((s) => fromState(s, layerOps.moveLayerToIndex(toState(s), id, targetIndex, notifyPatch)));
}

function reorderLayerSilent(id: string, dir: 'front' | 'back' | 'forward' | 'backward'): void {
	activeStore().update((s) => fromOthers(s, layerOps.reorderLayerSilent(toState(s), id, dir)));
}

/** Which layer somebody draws on is no change of the board, and nobody is told. */
function setActiveLayerId(id: string): void {
	activeStore().update((s) => ({ ...s, activeLayerId: resolveWhiteboardLayerId(s.layers, id), putOff: null }));
}

function setLayerVisible(id: string, visible: boolean): void {
	updateLayer(id, { visible });
}

function setLayerLocked(id: string, locked: boolean): void {
	updateLayer(id, { locked });
}

function setLayerOpacity(id: string, opacity: number): void {
	updateLayer(id, { opacity: Math.max(0, Math.min(1, opacity)) });
}

function renameLayer(id: string, name: string): void {
	updateLayer(id, { name: name.trim() || 'Layer' });
}

function assignSelectionToLayer(layerId: string): void {
	change((s) => fromState(s, layerOps.assignSelectionToLayer(toState(s), layerId, notifyPatch)));
}

function select(ids: string[]): void {
	activeStore().update((s) => fromState(s, selOps.select(toState(s), ids)));
}

function selectAll(): void {
	activeStore().update((s) => fromState(s, selOps.selectAll(toState(s))));
}

function clearSelection(): void {
	activeStore().update((s) => fromState(s, selOps.clearSelection(toState(s))));
}

function toggleSelection(id: string): void {
	activeStore().update((s) => fromState(s, selOps.toggleSelection(toState(s), id)));
}

function setViewport(vp: VpType): void {
	activeStore().update((s) => fromState(s, vpOps.setViewport(toState(s), vp)));
}

function panBy(dx: number, dy: number): void {
	activeStore().update((s) => fromState(s, vpOps.panBy(toState(s), dx, dy)));
}

function zoomTo(zoom: number, cx: number, cy: number): void {
	activeStore().update((s) => fromState(s, vpOps.zoomTo(toState(s), zoom, cx, cy)));
}

const MOST_ONE_BY_ONE = 50;

/** Others see a step back at once, as the single changes it is. */
function tellStep(changes: Difference[]): void {
	const of = (list: string) => changes.filter(([key]) => key.startsWith(`${list}:`)).map(([key, was, is]) => ({ id: key.slice(list.length + 1), was, is }));
	const inLayers = of('layers'), inElements = of('elements'), gone = inElements.filter(({ is }) => !is);
	const fields = ({ was, is }: { was: Thing | null; is: Thing | null }) => pick(is!, changedFields(was!, is!));
	// A layer that comes back is there before what lies on it.
	for (const { was, is } of inLayers) if (!was) notifyPatch('layer:create', is);
	if (gone.length) notifyPatch('delete', { ids: gone.map(({ id }) => id) });
	// So many at once come with the save that follows. One by one all of it would be sent twice.
	const back = inElements.filter(({ was }) => !was);
	if (back.length <= MOST_ONE_BY_ONE) for (const { is } of back) notifyPatch('create', is);
	// What it did not have before has to be said as well: left out, the others would keep it.
	const said = (changes: Thing) => Object.fromEntries(Object.entries(changes).map(([field, value]) => [field, value ?? (field === 'angle' ? 0 : null)]));
	for (const one of inElements) if (one.was && one.is) notifyPatch('update', { id: one.id, changes: said(fields(one)) });
	for (const one of inLayers) if (one.was && one.is) notifyPatch('layer:update', { id: one.id, changes: fields(one) });
	for (const { id, is } of inLayers) if (!is) notifyPatch('layer:delete', { id });
	notifyPatch('replace', { document: null });
}

/** One step of this person back, or done again. One that changes nothing, since others changed or erased the same, is passed over. `stays` is not touched. */
function take(way: Way, stays?: ReadonlySet<Step>): void {
	// The stroke that is being painted would come on top of what goes, and nothing could be done again.
	if (get(lookOnly) || _painting()) return;
	const [from, to] = way === 'undo' ? ['undoStack', 'redoStack'] as const : ['redoStack', 'undoStack'] as const;
	for (;;) {
		const s = get(activeStore()), step = s[from].at(-1);
		if (!step || stays?.has(step) || (way === 'redo' && heldByLock(step, s.layers))) return;
		const move = (now: BoardState, taken?: Step) => ({ [from]: s[from].slice(0, -1), ...(taken && { [to]: withStep(now[to], taken) }) });
		if (!('changes' in step)) {
			const there = s.layers.some(({ id }) => id === step.layerId);
			if (there && !step.run(way)) return;
			activeStore().update((now) => ({ ...now, ...move(now, there ? step : undefined) }));
			if (there) return;
			continue;
		}
		const board = { ...s, ...takeStep(step, { ...s, saved: [...s.saved, ...paintedSince(step, s.savedBefore)] }) }, changes = differences(s, board);
		if (!changes.length) {
			activeStore().update((now) => ({ ...now, ...move(now) }));
			continue;
		}
		// Until now others saw it like this, but for the colour of the board, which only comes with a save. A board that
		// somebody saved meanwhile is not newer than this step.
		const seen = new Set(_live() ? changes.map(([key]) => key).filter((key) => key !== 'board') : []);
		activeStore().update((now) => ({ ...now, own: tellOwn(now.own, now, now.ownAt, seen) }));
		const there = new Set(board.elements.map(({ id }) => id)), selection = new Set([...s.selection].filter((id) => there.has(id)));
		change((now) => ({ ...now, ...board, selection, ...move(now, stepOf(changes, s.activeLayerId)) }), 'none');
		tellStep(changes);
		showPictures(_activeBoardId, board.layers);
		return;
	}
}

const undo = (): void => take('undo');
const redo = (): void => take('redo');
/** Only what was done since `before`, the steps there were then. */
const undoSince = (before: Step[]): void => take('undo', new Set(before));

let _painting = (): boolean => false;
/** Says whether somebody has the pen down on a paint layer. */
function whilePainting(painting: () => boolean): void {
	_painting = painting;
}

/** A stroke on a paint layer is a step like any other. The answer is what this person can take back now. */
function addPaintStep(boardId: string, step: PaintedStep): Step[] {
	getStore(boardId).update((s) => ({ ...s, undoStack: withStep(s.undoStack, step), redoStack: [] }));
	return get(getStore(boardId)).undoStack;
}

function getDocument(): BoardDocument {
	const s = get(activeStore());
	return {
		boardId: s.boardId,
		version: s.version,
		elements: cloneElements(s.elements),
		layers: cloneWhiteboardLayers(s.layers),
		activeLayerId: s.activeLayerId,
		viewport: { ...s.viewport },
		canvasBgColor: s.canvasBgColor
	};
}

function snapshot(s: BoardState, elements: BoardElement[]): WhiteboardDocument {
	return {
		boardId: s.boardId,
		version: s.version,
		updatedAt: s.meta.updatedAt || Date.now(),
		elements: elements.map(toTransportElement),
		layers: cloneWhiteboardLayers(s.layers),
		activeLayerId: s.activeLayerId,
		viewport: { ...s.viewport },
		policy: { ...s.policy },
		meta: { ...s.meta },
		canvasBgColor: s.canvasBgColor
	};
}

function getSnapshotDocument(boardId = _activeBoardId): WhiteboardDocument {
	const s = get(getStore(boardId));
	return snapshot(s, s.elements);
}

/** How many bytes the server would count if the board were saved now. */
function bytes(boardId = _activeBoardId): number {
	const s = get(getStore(boardId));
	return bytesOf(snapshot(s, [])) + bytesOfList(s.elements);
}

/** The same without what this person drew and the server has not confirmed. */
function bytesOfOthers(boardId = _activeBoardId): number {
	const s = get(getStore(boardId)), here = new Map(s.elements.map((el) => [`elements:${el.id}`, el]));
	let all = bytes(boardId);
	for (const [key, { was }] of s.own) {
		if (!key.startsWith('elements:')) continue;
		const now = here.get(key);
		all += (was ? bytesOfOne(was) : 0) - (now ? bytesOfOne(now) : 0);
	}
	return all;
}

/** Takes on what somebody else changed. If it may not stay, all of it goes again before anybody sees it. */
function tryOut(takeOn: () => void, mayStay: () => boolean): boolean {
	const store = activeStore(), before = get(store);
	takeOn();
	if (mayStay()) return true;
	store.set(before);
	return false;
}

/** Which of this person's changes a document made now holds, for `confirmSaved`. */
function ownAt(boardId = _activeBoardId): number {
	return get(getStore(boardId)).ownAt;
}

/** From now on others can have seen what is not confirmed: it was sent, or the connection broke. */
function told(boardId: string): void {
	getStore(boardId).update((s) => ({ ...s, own: tellOwn(s.own, s, s.ownAt) }));
}

/** The server has `saved`, which held this person's changes until `through`. */
function confirmSaved(boardId: string, saved: WhiteboardDocument, through: number): void {
	getStore(boardId).update((s) => {
		const own = confirmOwn(s.own, { elements: saved.elements.map(fromTransportElement), layers: saved.layers ?? [], canvasBgColor: saved.canvasBgColor, policy: saved.policy ?? s.policy }, through);
		// A picture that somebody else made without the saved one can have come meanwhile.
		const layers = s.layers.map((layer) => onSavedPicture(layer, saved.layers ?? []));
		return { ...s, own, isDirty: own.size > 0, saved: saved.layers ?? [], savedBefore: gonePaint(s, saved.layers ?? []), server: saved, layers };
	});
	showPictures(boardId, get(getStore(boardId)).layers);
}

/** The server put this change into its board, which has this version now. False as for `takeChange`. */
function confirmChange(boardId: string, change: BoardChange, version: number, through: number): boolean {
	const { server } = get(getStore(boardId)), next = server?.version === version - 1 ? applyChange(server, change, version) : null;
	if (!next) return false;
	confirmSaved(boardId, next, through);
	getStore(boardId).update((s) => ({ ...s, version, heard: without(s.heard, keysOf(change)) }));
	return true;
}

function hasUnsaved(boardId = _activeBoardId): boolean {
	return get(getStore(boardId)).isDirty;
}

/** Whether something this person did would be gone with the page. */
function wouldLose(boardId = _activeBoardId): boolean {
	const s = get(getStore(boardId));
	return losesOwn(s.own, s);
}

/** Draw the board again when a picture it was waiting for has loaded. Nothing in it changed. */
function repaint(): void {
	activeStore().update((s) => ({ ...s }));
}

/**
 * The version is the server's. A save repeats the number it last gave and is refused with any
 * other, so nothing here may count it up.
 */
function setVersion(version: number, boardId = _activeBoardId): void {
	getStore(boardId).update((s) => ({ ...s, version }));
}

/** The version of the board as the server last gave it. */
const version = (boardId = _activeBoardId): number => get(getStore(boardId)).version;

export const elements = deriveActiveStore((s) => s.elements);
export const layers = deriveActiveStore((s) => s.layers);
export const viewport = deriveActiveStore((s) => s.viewport);
export const activeTool = deriveActiveStore((s) => s.activeTool);
export const activeLayerId = deriveActiveStore((s) => s.activeLayerId);
export const selection = deriveActiveStore((s) => s.selection);
export const currentStyle = deriveActiveStore((s) => s.style);
export const isDirty = deriveActiveStore((s) => s.isDirty);
export const policy = deriveActiveStore((s) => s.policy);
export const meta = deriveActiveStore((s) => s.meta);
export const canUndo = deriveActiveStore((s) => canTake(s.undoStack, s.layers));
export const canRedo = deriveActiveStore((s) => canTake(s.redoStack, s.layers) && !heldByLock(s.redoStack.at(-1), s.layers));
export const boardState = deriveActiveStore((s) => s);

export const boardStore = {
	subscribe: subscribeActiveStore,
	loadDocument,
	setDocument,
	takeDocument,
	takeChange,
	changeToSave,
	unsavedOfOthers,
	dropHeard,
	confirmChange,
	sameBoards,
	reset,
	forget,
	setBoardId,
	setTool,
	setStyle,
	setCanvasBgColor,
	setWhiteboardPolicy,
	pushHistoryCheckpoint,
	asOneStep,
	addPaintStep,
	whilePainting,
	addElement,
	addFlowMap,
	placeImport,
	updateElement,
	updateElementsBatch,
	deleteElements,
	reorderElement,
	duplicateElements,
	pasteElements,
	bringBack,
	addElementSilent,
	updateElementsSilent,
	deleteElementsSilent,
	ensureLayer,
	ensureLayerSilent,
	addLayer,
	addRasterLayer,
	updateLayer,
	updateLayerSilent,
	getLayer,
	getSavedLayer,
	setLayerPicture,
	deleteLayer,
	deleteLayerSilent,
	reorderLayer,
	moveLayerToIndex,
	reorderLayerSilent,
	setActiveLayerId,
	setLayerVisible,
	setLayerLocked,
	setLayerOpacity,
	renameLayer,
	assignSelectionToLayer,
	select,
	selectAll,
	clearSelection,
	toggleSelection,
	setViewport,
	panBy,
	zoomTo,
	undo,
	undoSince,
	redo,
	getDocument,
	getSnapshotDocument,
	bytes,
	bytesOfOthers,
	tryOut,
	ownAt,
	told,
	confirmSaved,
	hasUnsaved,
	wouldLose,
	repaint,
	setVersion,
	version
};
