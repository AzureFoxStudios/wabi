import { changedFields, pick, type Difference, type Thing } from './boardOwn';
import { layerAllowsErasing } from './layerEditingLocks';
import type { WhiteboardLayer } from './boardTypes';
import type { BoardElement } from './elementTypes';
import { createDefaultWhiteboardLayer, goesOnFrom, layerToDrawOn, normalizeWhiteboardLayers, onSavedPicture, othersPainted, resolveWhiteboardLayerId, sortWhiteboardLayers } from './layers';

// What this person did to a board, one step after the other, to take it back and to do it again. A step holds what they
// changed and nothing else: what somebody else draws, moves or paints meanwhile neither goes nor comes back with it.

export type Way = 'undo' | 'redo';

interface DrawnStep {
	/** Of each thing that changed how it was before and how it is after, by the key `differences` gives it. */
	changes: Map<string, [was: Thing | null, is: Thing | null]>;
	/** The layer this person drew on before. */
	layerId: string;
	at: number;
	bytes: number;
}

/** A stroke on a paint layer. It takes itself back in the picture of the layer; false: not now, the pen is down there. */
export interface PaintedStep {
	layerId: string;
	bytes: number;
	run: (way: Way) => boolean;
}

export type Step = DrawnStep | PaintedStep;

/** So much is kept. Everything older than what goes, goes too: nobody who steps back may find one missing in between. */
const MOST_STEPS = 100, MOST_BYTES = 64 * 1024 * 1024;
/** A slider and the colour field change something many times in one go. That is one step, until it pauses. */
const SLIDES = ['opacity', 'canvasBgColor'], PAUSE_MS = 1000;

export function withStep(steps: Step[], step: Step): Step[] {
	const next = [...steps, step].slice(-MOST_STEPS);
	let bytes = 0;
	return next.slice(next.findLastIndex((one) => (bytes += one.bytes) > MOST_BYTES && one !== step) + 1);
}

/** About what it takes in memory. Points weigh the most, and a line that was moved has new ones. */
const weigh = (changes: DrawnStep['changes']): number =>
	[...changes.values()].reduce((sum, [was, is]) => sum + 500 + 80 * (((is ?? was)?.points as unknown[] | undefined)?.length ?? 0), 0);

export const stepOf = (changes: Difference[], layerId: string): Step => {
	const all: DrawnStep['changes'] = new Map(changes.map(([key, was, is]) => [key, [was, is]]));
	return { changes: all, layerId, at: 0, bytes: weigh(all) };
};

function slidesOn({ changes, at }: DrawnStep, next: Difference[]): boolean {
	const [[key, was, is]] = next, [then, now] = changes.get(key) ?? [];
	return Date.now() - at < PAUSE_MS && next.length === 1 && changes.size === 1 && !!then && !!now && !!was && !!is
		&& [changedFields(then, now), changedFields(was, is)].every((fields) => fields.length === 1 && SLIDES.includes(fields[0]));
}

/** This person's steps with what they changed just now: `more` of the last one, or a step of its own. No changes start an empty one. */
export function remember(board: { undoStack: Step[]; redoStack: Step[]; activeLayerId: string }, changes: Difference[], more = false): Step[] {
	const { undoStack, redoStack, activeLayerId } = board, last = undoStack.at(-1);
	const goesOn = last && 'changes' in last && (!last.changes.size || (!redoStack.length && changes.length > 0 && (more || slidesOn(last, changes))));
	const open = goesOn ? last : null, all: DrawnStep['changes'] = new Map(open?.changes);
	for (const [key, was, is] of changes) {
		const [first, left] = all.get(key) ?? [was, was];
		// What somebody else changed on it since the step began does not go back with it.
		const before = first && left && was ? { ...first, ...pick(was, changedFields(left, was)) } : first;
		if (before || is) all.set(key, [before, is]);
		else all.delete(key);
	}
	const step = { changes: all, layerId: open?.changes.size ? open.layerId : activeLayerId, at: Date.now(), bytes: weigh(all) };
	return withStep(open ? undoStack.slice(0, -1) : undoStack, step);
}

/** Whether there is something to take back. A drag that moved nothing leaves an empty step, and a layer can be gone with its paint. */
export const canTake = (steps: Step[], layers: WhiteboardLayer[]): boolean =>
	steps.some((step) => 'changes' in step ? step.changes.size > 0 : layers.some(({ id }) => id === step.layerId));

/**
 * These go back one by one. The rest of a thing belongs together, like a text and its size or a line and its points, and
 * goes back only as long as nobody else changed any of it.
 */
const BY_THEMSELVES = ['opacity', 'strokeColor', 'fillColor', 'strokeDash', 'zIndex', 'layerId', 'locked'];

/** `now`, with what a step changed as it `was`. What somebody else changed since it was like `is` stays theirs. */
function back<T extends { updatedAt: number }>(now: T, was: Thing, is: Thing, alone: (field: string) => boolean): T {
	const theirs = changedFields(is, now as unknown as Thing), rest = theirs.every(alone);
	const fields = changedFields(was, is).filter((field) => alone(field) ? !theirs.includes(field) : rest);
	// The drawing of a layer is kept until `updatedAt` differs.
	return fields.length ? { ...now, ...pick(was, fields), updatedAt: Math.max(Date.now(), now.updatedAt + 1) } as T : now;
}

/** Whether doing this step again would delete a layer that somebody has locked since. */
export const heldByLock = (step: Step | undefined, layers: WhiteboardLayer[]): boolean =>
	!!step && 'changes' in step && layers.some((layer) => step.changes.get(`layers:${layer.id}`)?.[0] === null && !layerAllowsErasing(layer));

/** Paint layers that are gone, as they were saved last, where that has more on it than what this step brings back. */
export const paintedSince = (step: DrawnStep, gone: WhiteboardLayer[]): WhiteboardLayer[] =>
	gone.filter((layer) => goesOnFrom(layer, step.changes.get(`layers:${layer.id}`)?.[0] as Partial<WhiteboardLayer> | undefined));

type Board = { elements: BoardElement[]; layers: WhiteboardLayer[]; activeLayerId: string; canvasBgColor?: string };

/** What a board without a colour of its own has. */
export const BOARD_COLOUR = '#e6e6e6';

/** The board without this step. `saved`: the layers of the saved board, with what others painted on them. */
export function takeStep({ changes, layerId: before }: DrawnStep, board: Board & { saved: WhiteboardLayer[] }): Board {
	const byId = <T extends { id: string }>(list: T[]) => new Map(list.map((one) => [one.id, one]));
	const elements = byId(board.elements), layers = byId(board.layers);
	const of = (list: string) => [...changes].filter(([key]) => key.startsWith(`${list}:`)).map(([key, [was, is]]) => ({ id: key.slice(list.length + 1), was, is }));
	for (const { id, was, is } of of('layers')) {
		const now = layers.get(id);
		if (now && was && is) layers.set(id, back(now, was, is, () => true));
		else if (!now && was && !is) layers.set(id, onSavedPicture(was as unknown as WhiteboardLayer, board.saved));
	}
	const going = new Set(of('layers').filter(({ was }) => !was).map(({ id }) => id));
	for (const { id, was, is } of of('elements')) {
		const now = elements.get(id);
		// Somebody moved it off the layer that goes.
		if (!was && now && now.layerId !== is?.layerId && going.has(is?.layerId as string) && !going.has(now.layerId) && layers.has(now.layerId)) continue;
		if (!was) elements.delete(id);
		// Erased by somebody else, or there again.
		if (!was || !now === !!is) continue;
		const alone = (field: string) => BY_THEMSELVES.includes(field) || (now?.type !== 'stroke' && ['x', 'y', 'angle'].includes(field));
		const next = now ? back(now, was, is!, alone) : was as unknown as BoardElement;
		// The layer it was on can be gone. Something that comes back is on it again when that does.
		if (next !== now) elements.set(id, !now || layers.has(next.layerId) ? next : { ...next, layerId: now.layerId } as BoardElement);
	}
	for (const { id, was, is } of of('layers')) {
		const now = layers.get(id), used = [...elements.values()].some(({ layerId }) => layerId === id);
		// A layer goes again, unless somebody else has put something on it.
		if (!was && now && layers.size > 1 && !used && !othersPainted(now, is as Partial<WhiteboardLayer>)) layers.delete(id);
	}
	const [was, is] = changes.get('board') ?? [];
	// They stay on the layer they are on, except when the one they were on then comes back.
	const returns = layers.has(before) && !board.layers.some(({ id }) => id === before), sorted = sortWhiteboardLayers([...layers.values()]);
	return {
		elements: [...elements.values()],
		layers: sorted,
		activeLayerId: layerToDrawOn(sorted, returns ? before : board.activeLayerId, before),
		canvasBgColor: was && is && (board.canvasBgColor ?? BOARD_COLOUR) === (is.canvasBgColor ?? BOARD_COLOUR) ? was.canvasBgColor as string | undefined : board.canvasBgColor
	};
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
	canvasBgColor?: string;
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
		undoStack: [] as Step[],
		redoStack: [] as Step[],
		isDirty: false
	};
}
