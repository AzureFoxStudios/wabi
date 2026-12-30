import type { WhiteboardLayer } from './boardTypes';
import type { BoardElement } from './elementTypes';
import { cloneWhiteboardLayers, createDefaultWhiteboardLayer, layerToDrawOn, normalizeWhiteboardLayer, normalizeWhiteboardLayers, resolveWhiteboardLayerId, sortWhiteboardLayers } from './layers';

const MAX_UNDO = 50;
const MAX_UNDO_BYTES = 4 * 1024 * 1024;

export interface UndoEntry {
	elements: BoardElement[];
	layers: WhiteboardLayer[];
	activeLayerId: string;
	estimatedBytes: number;
}

export function cloneElement(el: BoardElement): BoardElement {
	if (el.type === 'stroke') {
		return { ...el, points: el.points.map((point) => ({ ...point })) };
	}
	return { ...el };
}

export function cloneElements(elements: BoardElement[]): BoardElement[] {
	return elements.map(cloneElement);
}

export function estimateBytes(elements: BoardElement[]): number {
	let bytes = 0;
	for (const el of elements) {
		bytes += 200;
		if (el.type === 'stroke') bytes += el.points.length * 24;
		if (el.type === 'code') bytes += el.code.length;
		if (el.type === 'text') bytes += el.text.length * 2;
	}
	return bytes;
}

export function estimateLayerBytes(layers: WhiteboardLayer[]): number {
	return layers.length * 128;
}

export function pushUndo(
	elements: BoardElement[],
	layers: WhiteboardLayer[],
	activeLayerId: string,
	undoStack: UndoEntry[]
): UndoEntry[] {
	const entry: UndoEntry = {
		elements: cloneElements(elements),
		layers: cloneWhiteboardLayers(layers),
		activeLayerId,
		estimatedBytes: estimateBytes(elements) + estimateLayerBytes(layers)
	};
	let stack = [...undoStack, entry];
	while (stack.length > MAX_UNDO) stack.shift();
	let total = 0;
	for (let i = stack.length - 1; i >= 0; i--) total += stack[i].estimatedBytes;
	while (total > MAX_UNDO_BYTES && stack.length > 1) {
		total -= stack[0].estimatedBytes;
		stack.shift();
	}
	return stack;
}

export function normalizeElementLayerId(element: BoardElement, layers: WhiteboardLayer[]): BoardElement {
	const layerId = resolveWhiteboardLayerId(layers, element.layerId);
	return element.layerId === layerId ? element : ({ ...element, layerId } as BoardElement);
}

export function normalizeElements(elements: BoardElement[], layers: WhiteboardLayer[]): BoardElement[] {
	return elements.map((element) => normalizeElementLayerId(cloneElement(element), layers));
}

export interface BoardDocument {
	boardId: string;
	version: number;
	elements: BoardElement[];
	layers: WhiteboardLayer[];
	activeLayerId: string;
	viewport: { x: number; y: number; zoom: number };
}

export function buildBoardStateFromDocument(doc: BoardDocument) {
	const layers = normalizeWhiteboardLayers(doc.layers || [], [createDefaultWhiteboardLayer()]);
	const activeLayerId = resolveWhiteboardLayerId(layers, doc.activeLayerId || layers[0]?.id || '');
	const elements = normalizeElements(doc.elements || [], layers);
	return {
		boardId: doc.boardId,
		version: doc.version,
		elements,
		layers,
		activeLayerId,
		viewport: { ...doc.viewport },
		selection: new Set<string>(),
		undoStack: [] as UndoEntry[],
		redoStack: [] as UndoEntry[],
		isDirty: false
	};
}

type Things = { id: string }[];
const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

/** `kept` with what somebody else changed between `before` and `after`. */
function carried<T extends { id: string }>(kept: T[], before: T[], after: T[]): T[] {
	const was = new Map(before.map((one) => [one.id, one])), is = new Map(after.map((one) => [one.id, one]));
	const held = new Set(kept.map((one) => one.id));
	const next = kept.filter((one) => is.has(one.id) || !was.has(one.id))
		.map((one) => { const now = is.get(one.id), then = was.get(one.id); return now && then && !same(now, then) ? now : one; });
	// Something this person made later is not in an older step; only what is new to both belongs there.
	for (const one of after) if (!was.has(one.id) && !held.has(one.id)) next.push(one);
	return next;
}

/**
 * Undo steps are pictures of the whole board. What another person draws, changes or erases goes into
 * every one of them, so that stepping back takes away one's own last step and nothing of theirs.
 */
export function carryOthersChanges(stack: UndoEntry[], before: Pick<UndoEntry, 'elements' | 'layers'>, after: Pick<UndoEntry, 'elements' | 'layers'>): UndoEntry[] {
	if (!stack.length) return stack;
	return stack.map((entry) => {
		const elements = carried(entry.elements, before.elements, after.elements), layers = carried(entry.layers, before.layers, after.layers);
		return { elements, layers, activeLayerId: layerToDrawOn(layers, entry.activeLayerId), estimatedBytes: estimateBytes(elements) + estimateLayerBytes(layers) };
	});
}

/** The single changes that turn `before` into `after`, for those who watch. */
export function stepChanges(before: BoardElement[], after: BoardElement[]): { made: BoardElement[]; changed: BoardElement[]; gone: string[] } {
	const was = new Map(before.map((one) => [one.id, one])), ids = new Set((after as Things).map((one) => one.id));
	return {
		made: after.filter((one) => !was.has(one.id)),
		changed: after.filter((one) => was.has(one.id) && !same(was.get(one.id), one)),
		gone: before.filter((one) => !ids.has(one.id)).map((one) => one.id)
	};
}
