import { flowLinksTouching, isFlowLink } from './flowMap';
import { layerAllowsUpdate, layerAllowsNewContent } from './layerEditingLocks';
import type { WhiteboardLayer } from './boardTypes';
import type { BoardElement } from './elementTypes';
import { generateElementId } from './elementTypes';
import { layerToDrawOn, resolveFlowLayerId, resolveWhiteboardLayerId, resolveWritableWhiteboardLayerId } from './layers';
import { cloneElement, cloneElements, estimateBytes, estimateLayerBytes, pushUndo, type UndoEntry } from './boardUndo';
import { cloneWhiteboardLayers } from './layers';

type PatchType = 'create' | 'update' | 'delete' | 'reorder' | 'replace';
type PatchListener = (type: PatchType, payload: unknown) => void;

export interface BoardState {
	elements: BoardElement[];
	layers: WhiteboardLayer[];
	activeLayerId: string;
	selection: Set<string>;
	undoStack: UndoEntry[];
	redoStack: UndoEntry[];
	isDirty: boolean;
}

function applyElementMutations(
	state: BoardState,
	fn: (state: BoardState) => BoardState,
	patchListener: PatchListener | null,
	patchType: PatchType,
	patchPayload: unknown
): BoardState {
	const next = fn(state);
	if (patchListener) patchListener(patchType, patchPayload);
	return next;
}

export function addElement(
	state: BoardState,
	el: BoardElement,
	patchListener: PatchListener | null,
	/** What a layer was just made for (a pasted picture): it goes there although the layer is locked. */
	ownLayer = false
): BoardState {
	const named = (id: string) => state.layers.find(layer => layer.id === id);
	// Somebody may delete a layer while the pen is down on it. The stroke then goes where the next one will.
	const selectedLayer = named(el.layerId || state.activeLayerId) ?? named(layerToDrawOn(state.layers, state.activeLayerId));
	if (!ownLayer && !layerAllowsNewContent(selectedLayer)) return state;
	let committed: BoardElement | null = null;
	const next = { ...state };
	next.undoStack = pushUndo(state.elements, state.layers, state.activeLayerId, state.undoStack);
	const targetLayerId = selectedLayer?.id ?? resolveWritableWhiteboardLayerId(next.layers, el.layerId || next.activeLayerId);
	committed = { ...el, layerId: targetLayerId } as BoardElement;
	next.elements = [...next.elements, committed];
	next.isDirty = true;
	next.redoStack = [];
	if (committed && patchListener) patchListener('create', committed);
	return next;
}

/** A whole flow map at once: one step to take back. */
export function addFlowMap(state: BoardState, els: BoardElement[], patchListener: PatchListener | null): BoardState {
	const layerId = resolveFlowLayerId(state.layers, state.activeLayerId);
	if (!els.length || !layerAllowsNewContent(state.layers.find((layer) => layer.id === layerId))) return state;
	const added = els.map((el) => ({ ...el, layerId }) as BoardElement);
	for (const el of added) patchListener?.('create', el);
	return {
		...state,
		elements: [...state.elements, ...added],
		undoStack: pushUndo(state.elements, state.layers, state.activeLayerId, state.undoStack),
		redoStack: [],
		isDirty: true
	};
}

export interface UpdateElementOptions {
	recordHistory?: boolean;
	emitPatch?: boolean;
}

export function updateElement(
	state: BoardState,
	id: string,
	partial: Partial<BoardElement>,
	options: UpdateElementOptions = {},
	patchListener: PatchListener | null = null
): BoardState {
	const { recordHistory = true, emitPatch = true } = options;
	const idx = state.elements.findIndex((e) => e.id === id);
	if (idx === -1) return state;
	if (!layerAllowsUpdate(state.layers.find(layer => layer.id === state.elements[idx].layerId), partial)) return state;

	const next: BoardState = {
		...state,
		elements: [...state.elements],
		undoStack: recordHistory ? pushUndo(state.elements, state.layers, state.activeLayerId, state.undoStack) : state.undoStack,
		redoStack: recordHistory ? [] : state.redoStack,
		isDirty: true
	};
	const layerId = partial.layerId ? resolveWhiteboardLayerId(next.layers, partial.layerId) : next.elements[idx].layerId;
	next.elements[idx] = { ...next.elements[idx], ...partial, layerId, updatedAt: Date.now() } as BoardElement;
	if (emitPatch && patchListener) patchListener('update', { id, changes: partial });
	return next;
}

export interface BatchEntry {
	id: string;
	partial: Partial<BoardElement>;
}

export function updateElementsBatch(
	state: BoardState,
	entries: BatchEntry[],
	options: UpdateElementOptions = {},
	patchListener: PatchListener | null = null
): BoardState {
	if (entries.length === 0) return state;
	const { recordHistory = true, emitPatch = true } = options;

	const byId = new Map<string, Partial<BoardElement>>();
	for (const entry of entries) {
	 const element = state.elements.find(element => element.id === entry.id);
	 if (element && layerAllowsUpdate(state.layers.find(layer => layer.id === element.layerId), entry.partial)) byId.set(entry.id, entry.partial);
	}

	// Skip the clone entirely if no targeted element exists in this state.
	const exists = state.elements.some((e) => byId.has(e.id));
	if (!exists) return state;

	const next: BoardState = {
		...state,
		elements: [...state.elements],
		undoStack: recordHistory ? pushUndo(state.elements, state.layers, state.activeLayerId, state.undoStack) : state.undoStack,
		redoStack: recordHistory ? [] : state.redoStack,
		isDirty: true
	};

	for (let i = 0; i < next.elements.length; i++) {
		const el = next.elements[i];
		const partial = byId.get(el.id);
		if (!partial) continue;
		const layerId = partial.layerId ? resolveWhiteboardLayerId(next.layers, partial.layerId) : el.layerId;
		next.elements[i] = { ...el, ...partial, layerId, updatedAt: Date.now() } as BoardElement;
		if (emitPatch && patchListener) patchListener('update', { id: el.id, changes: partial });
	}
	return next;
}

export function deleteElements(
	state: BoardState,
	ids: string[],
	patchListener: PatchListener | null
): BoardState {
	if (ids.length === 0) return state;
	ids = ids.filter(id => { const element = state.elements.find(element => element.id === id); const layer = state.layers.find(layer => layer.id === element?.layerId); return element && !element.locked && !layer?.locked && !layer?.lockPixels && !layer?.lockPosition; });
	if (!ids.length) return state;
	// A link is nothing without its part, so it goes in the same step.
	ids = [...new Set([...ids, ...flowLinksTouching(state.elements, new Set(ids)).map((link) => link.id)])];
	const idSet = new Set(ids);
	const next: BoardState = {
		...state,
		elements: state.elements.filter((e) => !idSet.has(e.id)),
		selection: new Set([...state.selection].filter((id) => !idSet.has(id))),
		undoStack: pushUndo(state.elements, state.layers, state.activeLayerId, state.undoStack),
		redoStack: [],
		isDirty: true
	};
	if (patchListener) patchListener('delete', { ids });
	return next;
}

export function reorderElement(
	state: BoardState,
	id: string,
	dir: 'front' | 'back' | 'forward' | 'backward',
	patchListener: PatchListener | null
): BoardState {
	const sorted = [...state.elements].sort((a, b) => a.zIndex - b.zIndex);
	const idx = sorted.findIndex((e) => e.id === id);
	if (idx === -1) return state;

	if (dir === 'front') {
		const maxZ = sorted.length > 0 ? sorted[sorted.length - 1].zIndex + 1 : 1;
		sorted[idx] = { ...sorted[idx], zIndex: maxZ } as BoardElement;
	} else if (dir === 'back') {
		const minZ = sorted.length > 0 ? sorted[0].zIndex - 1 : 0;
		sorted[idx] = { ...sorted[idx], zIndex: minZ } as BoardElement;
	} else if (dir === 'forward' && idx < sorted.length - 1) {
		const above = sorted[idx + 1].zIndex;
		sorted[idx] = { ...sorted[idx], zIndex: above + 1 } as BoardElement;
	} else if (dir === 'backward' && idx > 0) {
		const below = sorted[idx - 1].zIndex;
		sorted[idx] = { ...sorted[idx], zIndex: below - 1 } as BoardElement;
	}

	const next: BoardState = {
		...state,
		elements: sorted,
		undoStack: pushUndo(state.elements, state.layers, state.activeLayerId, state.undoStack),
		redoStack: [],
		isDirty: true
	};
	if (patchListener) patchListener('reorder', { id, dir });
	return next;
}

export function duplicateElements(
	state: BoardState,
	ids: string[],
	patchListener: PatchListener | null
): BoardState {
	const newEls: BoardElement[] = [];
	let offset = 1;
	const copyOf = new Map<string, string>();
	for (const id of ids) {
		const src = state.elements.find((e) => e.id === id);
		if (!src || isFlowLink(src) || !layerAllowsNewContent(state.layers.find(layer => layer.id === src.layerId))) continue;
		const maxZ = state.elements
			.filter((element) => element.layerId === src.layerId)
			.reduce((m, e) => Math.max(m, e.zIndex), 0);
		const baseDup = {
			...src,
			id: generateElementId(),
			x: src.x + 20,
			y: src.y + 20,
			zIndex: maxZ + offset,
			layerId: resolveWhiteboardLayerId(state.layers, src.layerId),
			updatedAt: Date.now()
		};
		const dup = src.type === 'stroke'
			? ({ ...baseDup, points: src.points.map((point) => ({ ...point, x: point.x + 20, y: point.y + 20 })) } as BoardElement)
			: (baseDup as BoardElement);
		newEls.push(dup);
		copyOf.set(src.id, dup.id);
		offset++;
	}
	// Links between two copied parts come along and join the copies.
	for (const link of state.elements) {
		if (!isFlowLink(link)) continue;
		const fromId = copyOf.get(link.fromId);
		const toId = copyOf.get(link.toId);
		if (!fromId || !toId || !layerAllowsNewContent(state.layers.find((layer) => layer.id === link.layerId))) continue;
		newEls.push({ ...link, id: generateElementId(), fromId, toId, x: link.x + 20, y: link.y + 20, zIndex: link.zIndex + offset, updatedAt: Date.now() });
	}
	if (!newEls.length) return state;

	const next: BoardState = {
		...state,
		elements: [...state.elements, ...newEls],
		selection: new Set(newEls.map((e) => e.id)),
		undoStack: pushUndo(state.elements, state.layers, state.activeLayerId, state.undoStack),
		redoStack: [],
		isDirty: true
	};
	for (const el of newEls) {
		if (patchListener) patchListener('create', el);
	}
	return next;
}

export function addElementSilent(state: BoardState, el: BoardElement): BoardState {
	if (state.elements.some((existing) => existing.id === el.id)) return state;
	const normalized: BoardElement = { ...el } as BoardElement;
	if (el.type === 'stroke') {
		(normalized as Extract<BoardElement, { type: 'stroke' }>).points = el.points.map((point) => ({ ...point }));
	}
	return { ...state, elements: [...state.elements, normalized] };
}

export function updateElementSilent(state: BoardState, id: string, partial: Partial<BoardElement>): BoardState {
	const idx = state.elements.findIndex((e) => e.id === id);
	if (idx === -1) return state;
	const els = [...state.elements];
	els[idx] = {
		...els[idx],
		...partial,
		layerId: partial.layerId ? resolveWhiteboardLayerId(state.layers, partial.layerId) : els[idx].layerId,
		// The drawing of a layer is kept until this differs.
		updatedAt: Math.max(partial.updatedAt ?? Date.now(), els[idx].updatedAt + 1)
	} as BoardElement;
	return { ...state, elements: els };
}

export function deleteElementsSilent(state: BoardState, ids: string[]): BoardState {
	const idSet = new Set(ids);
	return {
		...state,
		elements: state.elements.filter((e) => !idSet.has(e.id)),
		selection: new Set([...state.selection].filter((id) => !idSet.has(id)))
	};
}
