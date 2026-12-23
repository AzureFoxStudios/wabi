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
import { DEFAULT_STYLE, fromTransportElement, toTransportElement } from './elementTypes';
import {
	cloneWhiteboardLayers,
	createDefaultWhiteboardLayer,
	normalizeWhiteboardLayers,
	resolveWhiteboardLayerId
} from './layers';
import {
	cloneElements,
	buildBoardStateFromDocument,
	normalizeElements,
	pushUndo,
	type UndoEntry,
	carryOthersChanges,
	stepChanges,
	type BoardDocument
} from './boardUndo';
import * as elemOps from './boardElements';
import * as layerOps from './boardLayerOps';
import * as selOps from './boardSelection';
import * as vpOps from './boardViewport';
import type { WhiteboardViewport as VpType } from './boardViewport';

export type ToolType = 'select' | 'pen' | 'line' | 'rect' | 'ellipse' | 'arrow' | 'text' | 'eraser' | 'pan';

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
	undoStack: UndoEntry[];
	redoStack: UndoEntry[];
	isDirty: boolean;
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
		canvasBgColor: '#e6e6e6'
	};
}

const _boards = new Map<string, ReturnType<typeof writable<BoardState>>>();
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

type PatchType = 'create' | 'update' | 'delete' | 'reorder' | 'replace' | 'layer:create' | 'layer:update' | 'layer:delete' | 'layer:reorder' | 'layer:select';
type PatchListener = (type: PatchType, payload: unknown) => void;
const _patchListeners = new Map<string, PatchListener>();

export function setPatchListener(fn: PatchListener | null): void {
	if (_activeBoardId) {
		if (fn) _patchListeners.set(_activeBoardId, fn);
		else _patchListeners.delete(_activeBoardId);
	}
}

function notifyPatch(type: PatchType, payload: unknown): void {
	const listener = _patchListeners.get(_activeBoardId);
	if (listener) listener(type, payload);
}

function toState(s: BoardState): elemOps.BoardState & layerOps.BoardState & selOps.BoardState & vpOps.BoardState {
	return s as elemOps.BoardState & layerOps.BoardState & selOps.BoardState & vpOps.BoardState;
}

function fromState(s: BoardState, partial: Partial<BoardState>): BoardState {
	return { ...s, ...partial };
}

function loadDocument(doc: BoardDocument): void {
	const state = buildBoardStateFromDocument({
		...doc,
		viewport: doc.viewport || { x: 0, y: 0, zoom: 1 }
	});
	activeStore().update((s) => ({ ...s, ...state, viewport: state.viewport || { x: 0, y: 0, zoom: 1 } } as BoardState));
}

function setDocument(doc: WhiteboardDocument): void {
	activeStore().update((s) => {
		const layers = normalizeWhiteboardLayers(doc.layers || [], [createDefaultWhiteboardLayer()]);
		const activeLayerId = resolveWhiteboardLayerId(layers, typeof doc.activeLayerId === 'string' ? doc.activeLayerId : layers[0]?.id || '');
		const elements = normalizeElements((doc.elements || []).map(fromTransportElement), layers);
		for (const layer of layers) {
			if (layer.mode === 'raster' && layer.assetUrl) {
				void import('./rasterLayers').then(({ hydrateRasterLayer }) => hydrateRasterLayer(layer.id, layer.assetUrl!)).catch(() => undefined);
			}
		}
		return {
			...s,
			boardId: doc.boardId || s.boardId,
			version: typeof doc.version === 'number' ? doc.version : 0,
			policy: doc.policy ? { ...doc.policy } : { ...DEFAULT_WHITEBOARD_POLICY },
			meta: doc.meta ? { ...doc.meta } : { updatedAt: 0, updatedBy: 0 },
			canvasBgColor: typeof doc.canvasBgColor === 'string' && doc.canvasBgColor ? doc.canvasBgColor : '#e6e6e6',
			elements,
			layers,
			activeLayerId,
			viewport: {
				x: Number.isFinite(doc.viewport?.x) ? doc.viewport!.x : 0,
				y: Number.isFinite(doc.viewport?.y) ? doc.viewport!.y : 0,
				zoom: Number.isFinite(doc.viewport?.zoom) ? doc.viewport!.zoom : 1
			},
			selection: new Set<string>(),
			// The same board as others left it: this person's own steps can still be taken back.
			undoStack: s.boardId === (doc.boardId || s.boardId) ? carryOthersChanges(s.undoStack, s, { elements, layers }) : [],
			redoStack: s.boardId === (doc.boardId || s.boardId) ? carryOthersChanges(s.redoStack, s, { elements, layers }) : [],
			isDirty: false
		};
	});
}

function reset(): void {
	activeStore().set(defaultState());
}

function setBoardId(id: string): void {
	_activeBoardId = id;
	activeBoardStore.set(getStore(id));
	activeStore().update((s) => ({
		...s,
		boardId: id,
		layers: s.layers.length > 0 ? s.layers : [createDefaultWhiteboardLayer()],
		activeLayerId: resolveWhiteboardLayerId(s.layers.length > 0 ? s.layers : [createDefaultWhiteboardLayer()], s.activeLayerId)
	}));
}

function setTool(tool: ToolType): void {
	activeStore().update((s) => ({ ...s, activeTool: tool }));
}

function setStyle(partial: Partial<BoardStyle>): void {
	activeStore().update((s) => ({ ...s, style: { ...s.style, ...partial } }));
}

function setCanvasBgColor(color: string | undefined): void {
	activeStore().update((s) => ({ ...s, canvasBgColor: color, isDirty: true }));
}

function setWhiteboardPolicy(policy: WhiteboardPolicy): void {
	activeStore().update((s) => ({ ...s, policy: { ...policy }, isDirty: true }));
}

function pushHistoryCheckpoint(): void {
	activeStore().update((s) => ({ ...s, undoStack: pushUndo(s.elements, s.layers, s.activeLayerId, s.undoStack), redoStack: [] }));
}

function addElement(el: BoardElement): void {
	activeStore().update((s) => fromState(s, elemOps.addElement(toState(s), el, notifyPatch)));
}

/** Put a pasted or dropped element on the layer made for it. Those layers are locked from the start. */
function placeImport(el: BoardElement): void {
	activeStore().update((s) => fromState(s, elemOps.addElement(toState(s), el, notifyPatch, true)));
}

function updateElement(id: string, partial: Partial<BoardElement>, options: elemOps.UpdateElementOptions = {}): void {
	activeStore().update((s) => fromState(s, elemOps.updateElement(toState(s), id, partial, options, notifyPatch)));
}

function updateElementsBatch(entries: Array<{ id: string; partial: Partial<BoardElement> }>, options: elemOps.UpdateElementOptions = {}): void {
	if (entries.length === 0) return;
	activeStore().update((s) => fromState(s, elemOps.updateElementsBatch(toState(s), entries, options, notifyPatch)));
}

function deleteElements(ids: string[]): void {
	activeStore().update((s) => fromState(s, elemOps.deleteElements(toState(s), ids, notifyPatch)));
}

function reorderElement(id: string, dir: 'front' | 'back' | 'forward' | 'backward'): void {
	activeStore().update((s) => fromState(s, elemOps.reorderElement(toState(s), id, dir, notifyPatch)));
}

function duplicateElements(ids: string[]): void {
	activeStore().update((s) => fromState(s, elemOps.duplicateElements(toState(s), ids, notifyPatch)));
}

/** A change that came from somebody else: it stays when this person steps back. */
function fromOthers(s: BoardState, partial: Partial<BoardState>): BoardState {
	const next = fromState(s, partial);
	return { ...next, undoStack: carryOthersChanges(s.undoStack, s, next), redoStack: carryOthersChanges(s.redoStack, s, next) };
}

function addElementSilent(el: BoardElement): void {
	activeStore().update((s) => fromOthers(s, elemOps.addElementSilent(toState(s), el)));
}

function updateElementSilent(id: string, partial: Partial<BoardElement>): void {
	activeStore().update((s) => fromOthers(s, elemOps.updateElementSilent(toState(s), id, partial)));
}

function deleteElementsSilent(ids: string[]): void {
	activeStore().update((s) => fromOthers(s, elemOps.deleteElementsSilent(toState(s), ids)));
}

function ensureLayer(layer: Partial<WhiteboardLayer> & { id?: string; name?: string }): WhiteboardLayer {
	let created: WhiteboardLayer | null = null;
	activeStore().update((s) => {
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
		return fromState(s, result.state);
	});
	return created || createDefaultWhiteboardLayer();
}

function addLayer(partial: Partial<WhiteboardLayer>): WhiteboardLayer {
	let created: WhiteboardLayer | null = null;
	activeStore().update((s) => {
		const result = layerOps.addLayer(toState(s), partial, notifyPatch);
		created = result.created;
		return fromState(s, result.state);
	});
	return created || createDefaultWhiteboardLayer();
}

function addRasterLayer(name = 'Paint'): WhiteboardLayer {
	let created: WhiteboardLayer | null = null;
	activeStore().update((s) => {
		const result = layerOps.addRasterLayer(toState(s), name, notifyPatch);
		created = result.created;
		return fromState(s, result.state);
	});
	return created || createDefaultWhiteboardLayer();
}

function updateLayer(id: string, partial: Partial<WhiteboardLayer>): void {
	activeStore().update((s) => fromState(s, layerOps.updateLayer(toState(s), id, partial, notifyPatch)));
}

function updateLayerSilent(id: string, partial: Partial<WhiteboardLayer>): void {
	activeStore().update((s) => fromState(s, layerOps.updateLayerSilent(toState(s), id, partial)));
}

function deleteLayer(id: string): void {
	activeStore().update((s) => fromState(s, layerOps.deleteLayer(toState(s), id, notifyPatch)));
}

function deleteLayerSilent(id: string): void {
	activeStore().update((s) => fromState(s, layerOps.deleteLayerSilent(toState(s), id)));
}

function reorderLayer(id: string, dir: 'front' | 'back' | 'forward' | 'backward'): void {
	activeStore().update((s) => fromState(s, layerOps.reorderLayer(toState(s), id, dir, notifyPatch)));
}

function moveLayerToIndex(id: string, targetIndex: number): void {
	activeStore().update((s) => fromState(s, layerOps.moveLayerToIndex(toState(s), id, targetIndex, notifyPatch)));
}

function reorderLayerSilent(id: string, dir: 'front' | 'back' | 'forward' | 'backward'): void {
	activeStore().update((s) => fromState(s, layerOps.reorderLayerSilent(toState(s), id, dir)));
}

function setActiveLayerId(id: string): void {
	activeStore().update((s) => fromState(s, layerOps.setActiveLayerId(toState(s), id, notifyPatch)));
}

function setActiveLayerIdSilent(id: string): void {
	activeStore().update((s) => fromState(s, layerOps.setActiveLayerIdSilent(toState(s), id)));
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
	activeStore().update((s) => fromState(s, layerOps.assignSelectionToLayer(toState(s), layerId, notifyPatch)));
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

/** Others see a step back at once, as the single changes it is. */
function tellStep(before: BoardElement[], after: BoardElement[]): void {
	const { made, changed, gone } = stepChanges(before, after);
	if (gone.length) notifyPatch('delete', { ids: gone });
	for (const element of made) notifyPatch('create', element);
	for (const element of changed) notifyPatch('update', { id: element.id, changes: element });
	notifyPatch('replace', { document: null });
}

function undo(): void {
	activeStore().update((s) => {
		if (s.undoStack.length === 0) return s;
		const stack = [...s.undoStack];
		const entry = stack.pop()!;
		const redoEntry: UndoEntry = {
			elements: cloneElements(s.elements),
			layers: cloneWhiteboardLayers(s.layers),
			activeLayerId: s.activeLayerId,
			estimatedBytes: 0
		};
		tellStep(s.elements, entry.elements);
		return { ...s, elements: entry.elements, layers: entry.layers, activeLayerId: entry.activeLayerId, undoStack: stack, redoStack: [...s.redoStack, redoEntry], isDirty: true };
	});
}

function redo(): void {
	activeStore().update((s) => {
		if (s.redoStack.length === 0) return s;
		const stack = [...s.redoStack];
		const entry = stack.pop()!;
		const undoEntry: UndoEntry = {
			elements: cloneElements(s.elements),
			layers: cloneWhiteboardLayers(s.layers),
			activeLayerId: s.activeLayerId,
			estimatedBytes: 0
		};
		tellStep(s.elements, entry.elements);
		return { ...s, elements: entry.elements, layers: entry.layers, activeLayerId: entry.activeLayerId, undoStack: [...s.undoStack, undoEntry], redoStack: stack, isDirty: true };
	});
}

function getDocument(): BoardDocument {
	const s = get(activeStore());
	return {
		boardId: s.boardId,
		version: s.version,
		elements: cloneElements(s.elements),
		layers: cloneWhiteboardLayers(s.layers),
		activeLayerId: s.activeLayerId,
		viewport: { ...s.viewport }
	};
}

function getSnapshotDocument(): WhiteboardDocument {
	const s = get(activeStore());
	return {
		boardId: s.boardId,
		version: s.version,
		updatedAt: s.meta.updatedAt || Date.now(),
		elements: s.elements.map(toTransportElement),
		layers: cloneWhiteboardLayers(s.layers),
		activeLayerId: s.activeLayerId,
		viewport: { ...s.viewport },
		policy: { ...s.policy },
		meta: { ...s.meta },
		canvasBgColor: s.canvasBgColor
	};
}

function markClean(): void {
	activeStore().update((s) => ({ ...s, isDirty: false }));
}

/** Draw the board again when a picture it was waiting for has loaded. Nothing in it changed. */
function repaint(): void {
	activeStore().update((s) => ({ ...s }));
}

/**
 * The version is the server's. A save repeats the number it last gave and is refused with any
 * other, so nothing here may count it up.
 */
function setVersion(version: number): void {
	activeStore().update((s) => ({ ...s, version }));
}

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
export const canUndo = deriveActiveStore((s) => s.undoStack.length > 0);
export const canRedo = deriveActiveStore((s) => s.redoStack.length > 0);
export const boardState = deriveActiveStore((s) => s);

export const boardStore = {
	subscribe: subscribeActiveStore,
	loadDocument,
	setDocument,
	reset,
	setBoardId,
	setTool,
	setStyle,
	setCanvasBgColor,
	setWhiteboardPolicy,
	pushHistoryCheckpoint,
	addElement,
	placeImport,
	updateElement,
	updateElementsBatch,
	deleteElements,
	reorderElement,
	duplicateElements,
	addElementSilent,
	updateElementSilent,
	deleteElementsSilent,
	ensureLayer,
	ensureLayerSilent,
	addLayer,
	addRasterLayer,
	updateLayer,
	updateLayerSilent,
	deleteLayer,
	deleteLayerSilent,
	reorderLayer,
	moveLayerToIndex,
	reorderLayerSilent,
	setActiveLayerId,
	setActiveLayerIdSilent,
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
	redo,
	getDocument,
	getSnapshotDocument,
	markClean,
	repaint,
	setVersion
};
