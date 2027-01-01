import { flowLinksTouching, isFlowLink } from './flowMap';
import { layerAllowsErasing, layerAllowsUpdate, layerAllowsNewContent } from './layerEditingLocks';
import type { WhiteboardLayer } from './boardTypes';
import type { BoardElement } from './elementTypes';
import { generateElementId } from './elementTypes';
import { layerToDrawOn, resolveFlowLayerId, resolveWhiteboardLayerId, resolveWritableWhiteboardLayerId } from './layers';
import { placeLine, roundFine } from './penLine';

type PatchType = 'create' | 'update' | 'delete' | 'reorder' | 'replace';
type PatchListener = (type: PatchType, payload: unknown) => void;

export interface BoardState {
	elements: BoardElement[];
	layers: WhiteboardLayer[];
	activeLayerId: string;
	selection: Set<string>;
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
	const targetLayerId = selectedLayer?.id ?? resolveWritableWhiteboardLayerId(next.layers, el.layerId || next.activeLayerId);
	committed = { ...el, layerId: targetLayerId } as BoardElement;
	next.elements = [...next.elements, committed];
	next.isDirty = true;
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
		isDirty: true
	};
}

export interface UpdateElementOptions {
	/** False: it goes on with the last step to take back, and is no step of its own. */
	recordHistory?: boolean;
	emitPatch?: boolean;
}

/** The drawing of a layer is kept until this differs. Two changes can come within one millisecond. */
const laterThan = (el: BoardElement, now = Date.now()): number => Math.max(now, (el.updatedAt || 0) + 1);

export function updateElement(
	state: BoardState,
	id: string,
	partial: Partial<BoardElement>,
	options: UpdateElementOptions = {},
	patchListener: PatchListener | null = null
): BoardState {
	const { emitPatch = true } = options;
	const idx = state.elements.findIndex((e) => e.id === id);
	if (idx === -1) return state;
	if (!layerAllowsUpdate(state.layers.find(layer => layer.id === state.elements[idx].layerId), partial)) return state;

	const next: BoardState = {
		...state,
		elements: [...state.elements],
		isDirty: true
	};
	const layerId = partial.layerId ? resolveWhiteboardLayerId(next.layers, partial.layerId) : next.elements[idx].layerId;
	next.elements[idx] = { ...next.elements[idx], ...partial, layerId, updatedAt: laterThan(next.elements[idx]) } as BoardElement;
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
	const { emitPatch = true } = options;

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
		isDirty: true
	};

	for (let i = 0; i < next.elements.length; i++) {
		const el = next.elements[i];
		const partial = byId.get(el.id);
		if (!partial) continue;
		const layerId = partial.layerId ? resolveWhiteboardLayerId(next.layers, partial.layerId) : el.layerId;
		next.elements[i] = { ...el, ...partial, layerId, updatedAt: laterThan(el) } as BoardElement;
		if (emitPatch && patchListener) patchListener('update', { id: el.id, changes: partial });
	}
	return next;
}

/** Those of them that no lock holds on the board. */
export function mayErase({ elements, layers }: Pick<BoardState, 'elements' | 'layers'>, ids: Iterable<string>): string[] {
	const there = new Map(elements.map((el) => [el.id, el])), on = new Map(layers.map((layer) => [layer.id, layer]));
	return [...ids].filter((id) => {
		const el = there.get(id);
		return el && !el.locked && layerAllowsErasing(on.get(el.layerId));
	});
}

export function deleteElements(
	state: BoardState,
	ids: string[],
	patchListener: PatchListener | null
): BoardState {
	if (ids.length === 0) return state;
	ids = mayErase(state, ids);
	if (!ids.length) return state;
	// A link is nothing without its part, so it goes in the same step.
	ids = [...new Set([...ids, ...flowLinksTouching(state.elements, new Set(ids)).map((link) => link.id)])];
	const idSet = new Set(ids);
	const next: BoardState = {
		...state,
		elements: state.elements.filter((e) => !idSet.has(e.id)),
		selection: new Set([...state.selection].filter((id) => !idSet.has(id))),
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
		isDirty: true
	};
	if (patchListener) patchListener('reorder', { id, dir });
	return next;
}

/**
 * New things made like these, so far away from them and on top of the layer each goes to, and they are what is selected
 * then. A link between two of them joins the two new ones.
 */
function addCopies(
	state: BoardState,
	from: BoardElement[],
	dx: number,
	dy: number,
	layerFor: (el: BoardElement) => string,
	patchListener: PatchListener | null
): BoardState {
	const added: BoardElement[] = [], copyOf = new Map<string, string>(), top = new Map<string, number>();
	for (const { layerId, zIndex } of state.elements) top.set(layerId, Math.max(top.get(layerId) ?? 0, zIndex));
	const place = ({ x, y }: { x: number; y: number }) => ({ x: roundFine(x + dx), y: roundFine(y + dy) });
	const add = (el: BoardElement, more: object = {}) => {
		const layerId = layerFor(el);
		if (!layerAllowsNewContent(state.layers.find((layer) => layer.id === layerId))) return;
		const id = generateElementId(), zIndex = (top.get(layerId) ?? 0) + 1;
		top.set(layerId, zIndex);
		copyOf.set(el.id, id);
		added.push({ ...el, ...place(el), id, layerId, zIndex, updatedAt: Date.now(), ...more } as BoardElement);
	};
	for (const el of from) if (!isFlowLink(el)) add(el, el.type === 'stroke' ? placeLine(el)(place) : {});
	for (const link of from) {
		if (!isFlowLink(link)) continue;
		const fromId = copyOf.get(link.fromId), toId = copyOf.get(link.toId);
		if (fromId && toId) add(link, { fromId, toId });
	}
	if (!added.length) return state;
	for (const el of added) patchListener?.('create', el);
	return { ...state, elements: [...state.elements, ...added], selection: new Set(added.map(({ id }) => id)), isDirty: true };
}

export function duplicateElements(state: BoardState, ids: string[], patchListener: PatchListener | null): BoardState {
	// Links between two copied parts come along.
	const from = state.elements.filter((el) => ids.includes(el.id) || isFlowLink(el)).sort((a, b) => a.zIndex - b.zIndex);
	const there = new Set(state.layers.map(({ id }) => id)), drawn = layerToDrawOn(state.layers, state.activeLayerId);
	return addCopies(state, from, 20, 20, ({ layerId }) => there.has(layerId) ? layerId : drawn, patchListener);
}

/** What was copied, here or on another board, on the layer this person draws on. */
export function pasteElements(state: BoardState, from: BoardElement[], dx: number, dy: number, patchListener: PatchListener | null): BoardState {
	const layerId = resolveWritableWhiteboardLayerId(state.layers, state.activeLayerId);
	return addCopies(state, from, dx, dy, () => layerId, patchListener);
}

export function addElementSilent(state: BoardState, el: BoardElement): BoardState {
	if (state.elements.some((existing) => existing.id === el.id)) return state;
	const normalized: BoardElement = { ...el } as BoardElement;
	if (el.type === 'stroke') {
		(normalized as Extract<BoardElement, { type: 'stroke' }>).points = el.points.map((point) => ({ ...point }));
	}
	return { ...state, elements: [...state.elements, normalized] };
}

export function updateElementsSilent(state: BoardState, entries: BatchEntry[]): BoardState {
	const at = new Map(state.elements.map(({ id }, index) => [id, index])), els = [...state.elements];
	for (const { id, partial } of entries) {
		const idx = at.get(id);
		if (idx === undefined) continue;
		els[idx] = {
			...els[idx],
			...partial,
			// Also one that is not known here yet.
			layerId: partial.layerId || els[idx].layerId,
			updatedAt: laterThan(els[idx], partial.updatedAt)
		} as BoardElement;
	}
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
