import { flowLinksTouching } from './flowMap';
import { layerAllowsErasing, layerAllowsUpdate, layerAllowsNewContent } from './layerEditingLocks';
import type { WhiteboardLayer } from './boardTypes';
import type { BoardElement } from './elementTypes';
import { createDefaultWhiteboardLayer, createLayerId, createRasterWhiteboardLayer, layerToDrawOn, normalizeWhiteboardLayer, resolveWhiteboardLayerId, sortWhiteboardLayers } from './layers';

type PatchType = 'update' | 'delete' | 'layer:create' | 'layer:update' | 'layer:delete' | 'layer:reorder' | 'replace';
type PatchListener = (type: PatchType, payload: unknown) => void;

export interface BoardState {
	elements: BoardElement[];
	layers: WhiteboardLayer[];
	activeLayerId: string;
	selection: Set<string>;
	isDirty: boolean;
}

export function ensureLayer(
	state: BoardState,
	layer: Partial<WhiteboardLayer> & { id?: string; name?: string },
	patchListener: PatchListener | null
): { state: BoardState; created: WhiteboardLayer } {
	const existing = layer.id ? state.layers.find((candidate) => candidate.id === layer.id) : null;
	if (existing) return { state, created: existing };

	const now = Date.now();
	const normalized = normalizeWhiteboardLayer(
		{
			...layer,
			id: layer.id || createLayerId(layer.name || 'Layer'),
			name: layer.name || 'Layer',
			kind: layer.kind || 'content',
			visible: layer.visible ?? true,
			locked: layer.locked ?? false,
			opacity: layer.opacity ?? 1,
			order: layer.order ?? state.layers.length,
			createdAt: layer.createdAt || now,
			updatedAt: layer.updatedAt || now
		},
		state.layers.length,
		now
	);
	if (!normalized) {
		return { state, created: createDefaultWhiteboardLayer(now) };
	}
	const nextLayers = sortWhiteboardLayers([...state.layers, normalized]);
	const next: BoardState = {
		...state,
		layers: nextLayers,
		activeLayerId: resolveWhiteboardLayerId(nextLayers, state.activeLayerId)
	};
	if (patchListener) patchListener('layer:create', normalized);
	return { state: next, created: normalized };
}

export function addLayer(
	state: BoardState,
	partial: Partial<WhiteboardLayer>,
	patchListener: PatchListener | null
): { state: BoardState; created: WhiteboardLayer } {
	return ensureLayer(state, { ...partial, id: partial.id || createLayerId(partial.name || 'Layer') }, patchListener);
}

export function addRasterLayer(
	state: BoardState,
	name: string,
	patchListener: PatchListener | null
): { state: BoardState; created: WhiteboardLayer } {
	const created = createRasterWhiteboardLayer(name, state.layers.length);
	const nextLayers = sortWhiteboardLayers([...state.layers, created]);
	const next: BoardState = {
		...state,
		layers: nextLayers,
		activeLayerId: created.id,
		isDirty: true
	};
	if (patchListener) patchListener('layer:create', created);
	return { state: next, created };
}

export function updateLayer(
	state: BoardState,
	id: string,
	partial: Partial<WhiteboardLayer>,
	patchListener: PatchListener | null
): BoardState {
	const idx = state.layers.findIndex((layer) => layer.id === id);
	if (idx === -1) return state;
	const current = state.layers[idx];
	const updated = normalizeWhiteboardLayer(
		{ ...current, ...partial, id: current.id, updatedAt: Date.now() },
		idx
	) || current;
	const nextLayers = sortWhiteboardLayers(state.layers.map((l, i) => i === idx ? updated : l));
	const next: BoardState = {
		...state,
		layers: nextLayers,
		activeLayerId: resolveWhiteboardLayerId(nextLayers, state.activeLayerId),
		elements: state.elements.map((element) =>
			element.layerId === current.id ? { ...element, layerId: current.id } : element
		),
		isDirty: true
	};
	if (patchListener) patchListener('layer:update', { id, changes: partial });
	return next;
}

export function updateLayerSilent(state: BoardState, id: string, partial: Partial<WhiteboardLayer>): BoardState {
	const idx = state.layers.findIndex((layer) => layer.id === id);
	if (idx === -1) return state;
	const current = state.layers[idx];
	const nextLayers = [...state.layers];
	nextLayers[idx] = normalizeWhiteboardLayer(
		{ ...current, ...partial, id: current.id, updatedAt: Date.now() },
		idx
	) || current;
	const sorted = sortWhiteboardLayers(nextLayers);
	return {
		...state,
		layers: sorted,
		activeLayerId: resolveWhiteboardLayerId(sorted, state.activeLayerId),
		elements: state.elements.map((element) =>
			element.layerId === current.id ? { ...element, layerId: current.id } : element
		)
	};
}

/** With everything on it, locked or not. */
export function deleteLayer(
	state: BoardState,
	id: string,
	patchListener: PatchListener | null
): BoardState {
	const target = state.layers.find((layer) => layer.id === id);
	if (!target || state.layers.length <= 1 || !layerAllowsErasing(target)) return state;
	const on = state.elements.filter(({ layerId }) => layerId === id).map((element) => element.id);
	// A link is nothing without its part, whichever layer it is on.
	const gone = new Set([...on, ...flowLinksTouching(state.elements, new Set(on)).map((link) => link.id)]);
	const nextLayers = sortWhiteboardLayers(state.layers.filter((layer) => layer.id !== id));
	const next: BoardState = {
		...state,
		layers: nextLayers,
		elements: state.elements.filter((element) => !gone.has(element.id)),
		selection: new Set([...state.selection].filter((one) => !gone.has(one))),
		activeLayerId: layerToDrawOn(nextLayers, state.activeLayerId),
		isDirty: true
	};
	if (patchListener) {
		// By name, and first: what is on a layer that goes stays for the others, and an older app puts it on another one.
		if (gone.size) patchListener('delete', { ids: [...gone] });
		patchListener('layer:delete', { id });
	}
	return next;
}

/**
 * Somebody else deleted it. What they knew to be on it they named before. What is still there they had not seen, or their
 * app is an older one, which puts it on another layer and saves that. It keeps its layer, so that it is on it again when
 * that comes back. Nobody else has to find out where it lies.
 */
export function deleteLayerSilent(state: BoardState, id: string): BoardState {
	if (state.layers.length <= 1 || !state.layers.some((layer) => layer.id === id)) return state;
	const layers = sortWhiteboardLayers(state.layers.filter((layer) => layer.id !== id));
	return { ...state, layers, activeLayerId: layerToDrawOn(layers, state.activeLayerId) };
}

export function reorderLayer(
	state: BoardState,
	id: string,
	dir: 'front' | 'back' | 'forward' | 'backward',
	patchListener: PatchListener | null
): BoardState {
	const sorted = sortWhiteboardLayers(state.layers);
	const currentIndex = sorted.findIndex((layer) => layer.id === id);
	if (currentIndex === -1) return state;

	const targetIndex =
		dir === 'front' ? sorted.length - 1
		: dir === 'back' ? 0
		: dir === 'forward' ? Math.min(sorted.length - 1, currentIndex + 1)
		: Math.max(0, currentIndex - 1);

	if (targetIndex === currentIndex) return state;
	const [layer] = sorted.splice(currentIndex, 1);
	sorted.splice(targetIndex, 0, layer);
	const next: BoardState = {
		...state,
		layers: sorted.map((candidate, order) => ({ ...candidate, order, updatedAt: Date.now() })),
		isDirty: true
	};
	if (patchListener) patchListener('layer:reorder', { id, dir });
	return next;
}

export function moveLayerToIndex(
	state: BoardState,
	id: string,
	targetIndex: number,
	patchListener: PatchListener | null
): BoardState {
	const sorted = sortWhiteboardLayers(state.layers);
	const currentIndex = sorted.findIndex((layer) => layer.id === id);
	if (currentIndex === -1) return state;
	const nextIndex = Math.max(0, Math.min(sorted.length - 1, targetIndex));
	if (nextIndex === currentIndex) return state;
	const [layer] = sorted.splice(currentIndex, 1);
	sorted.splice(nextIndex, 0, layer);
	const next: BoardState = {
		...state,
		layers: sorted.map((candidate, order) => ({ ...candidate, order, updatedAt: Date.now() })),
		isDirty: true
	};
	if (patchListener) patchListener('layer:reorder', { id, targetIndex: nextIndex });
	return next;
}

export function reorderLayerSilent(state: BoardState, id: string, dir: 'front' | 'back' | 'forward' | 'backward'): BoardState {
	const sorted = sortWhiteboardLayers(state.layers);
	const currentIndex = sorted.findIndex((layer) => layer.id === id);
	if (currentIndex === -1) return state;

	const targetIndex =
		dir === 'front' ? sorted.length - 1
		: dir === 'back' ? 0
		: dir === 'forward' ? Math.min(sorted.length - 1, currentIndex + 1)
		: Math.max(0, currentIndex - 1);

	if (targetIndex === currentIndex) return state;
	const [layer] = sorted.splice(currentIndex, 1);
	sorted.splice(targetIndex, 0, layer);
	return {
		...state,
		layers: sorted.map((candidate, order) => ({ ...candidate, order, updatedAt: Date.now() }))
	};
}

export function assignSelectionToLayer(
	state: BoardState,
	layerId: string,
	patchListener: PatchListener | null
): BoardState {
	const targetLayerId = resolveWhiteboardLayerId(state.layers, layerId);
	if (!layerAllowsNewContent(state.layers.find(layer => layer.id === targetLayerId))) return state;
	// Said at once: whoever deletes the layer it was on would otherwise delete it too.
	const moving = new Set([...state.selection].filter(id => { const element = state.elements.find(element => element.id === id); return element && layerAllowsUpdate(state.layers.find(layer => layer.id === element.layerId), { layerId: targetLayerId }); }));
	if (moving.size === 0) return state;
	const next: BoardState = {
		...state,
		elements: state.elements.map((element) =>
			moving.has(element.id) ? { ...element, layerId: targetLayerId, updatedAt: Date.now() } : element
		),
		isDirty: true
	};
	if (patchListener) {
		for (const { id, layerId } of state.elements) if (moving.has(id) && layerId !== targetLayerId) patchListener('update', { id, changes: { layerId: targetLayerId } });
		patchListener('replace', { document: null });
	}
	return next;
}
