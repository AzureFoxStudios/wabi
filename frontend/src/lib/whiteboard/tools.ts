import { get } from 'svelte/store';
import type { BatchEntry } from './boardElements';
import type { BoardElement, Point, StrokeElement, MathElement, TextElement } from './elementTypes';
import { generateElementId } from './elementTypes';
import { boardStore, lookOnly, type BoardStyle, type ToolType } from './boardStore';
import {
	pickElement,
	hitTestElement,
	hitTestHandle,
	getSelectionHandles,
	getSelectionBBox,
	getElementBBox,
	angleOf,
	frameOf,
	middleOf,
	movableOf,
	normalizeRect,
	turned,
	type Frame,
	type HandlePosition,
	type BBox
} from './coords';
import { canSnap, snapsNow, snapTo, type Guide } from './boardSnap';
import { placeFlowLinks } from './flowMap';
import { createFlowTool } from './flowTool';
import { resolveWritableWhiteboardLayerId } from './layers';
import { beginRasterStroke, commitRasterLayer, paintRasterDab, paintRasterSegment } from './rasterLayers';
import { measureMathElement, preloadMathElement } from './mathRender';
import { evenLine, isSoft, placeLine, roundFine, roundFor, smoothStrokePoints, storedLine } from './penLine';

// ---------------------------------------------------------------------------
// Tool event / interaction interfaces
// ---------------------------------------------------------------------------

export interface ToolPointerEvent {
	/** A finger. */
	touch?: boolean;
	boardX: number;
	boardY: number;
	screenX: number;
	screenY: number;
	pressure: number;
	shiftKey: boolean;
	ctrlKey: boolean;
	altKey: boolean;
	button: number;
}

export interface ToolInteraction {
	onPointerMove(e: ToolPointerEvent): void;
	onPointerUp(e: ToolPointerEvent): void;
	/** Only for what moves things already while it is pulled: nothing more of it gets onto the board. */
	stop?(): void;
	getPreview(): BoardElement | null;
	getSelectionRect(): BBox | null;
	/** What is in line with something else right now. */
	getGuides?(): Guide[];
}

export interface ToolHandler {
	id: ToolType | 'math';
	cursor: string;
	onPointerDown(e: ToolPointerEvent): ToolInteraction | null;
}

// ---------------------------------------------------------------------------
// Helper: create base element from current style
// ---------------------------------------------------------------------------

function makeBase(style: BoardStyle, type: string, x: number, y: number, elements: BoardElement[]): any {
	const state = get(boardStore);
	const activeLayerId = resolveWritableWhiteboardLayerId(state.layers, state.activeLayerId);
	const maxZ = elements
		.filter((element) => !activeLayerId || element.layerId === activeLayerId)
		.reduce((m, e) => Math.max(m, e.zIndex), 0);
	return {
		id: generateElementId(),
		type,
		x,
		y,
		width: 0,
		height: 0,
		rotation: 0,
		zIndex: maxZ + 1,
		layerId: activeLayerId,
		opacity: typeof style.opacity === 'number' ? style.opacity : 1,
		strokeColor: style.strokeColor,
		strokeWidth: style.strokeWidth,
		fillColor: style.fillColor,
		hardness: typeof style.hardness === 'number' ? style.hardness : 1,
		brushPreset: (style as { brushPreset?: string }).brushPreset,
		strokeDash: (style as { strokeDash?: number[] }).strokeDash,
		borderRadius: (style as { borderRadius?: number }).borderRadius,
		createdBy: '',
		updatedAt: Date.now(),
		locked: false
	};
}

// ---------------------------------------------------------------------------
// Raster brush tool
// ---------------------------------------------------------------------------

function createRasterBrushTool(): ToolHandler {
	return {
		id: 'pen',
		cursor: 'crosshair',
		onPointerDown(e) {
			const state = get(boardStore);
			const layer = state.layers.find((candidate) => candidate.id === state.activeLayerId);
			if (!layer || layer.mode !== 'raster') return null;
			const size = Math.max(1, state.style.strokeWidth || 1);
			const color = state.style.strokeColor;
			const opacity = state.style.opacity ?? 1;
			const hardness = state.style.hardness ?? 1;
			const eraser = false;
			let lastX = e.boardX;
			let lastY = e.boardY;
			beginRasterStroke(layer.id);
			paintRasterDab(layer.id, lastX, lastY, size, color, opacity, hardness, e.pressure, eraser);
			return {
				onPointerMove(ev) {
					paintRasterSegment(layer.id, lastX, lastY, ev.boardX, ev.boardY, size, color, opacity, hardness, ev.pressure, eraser);
					lastX = ev.boardX;
					lastY = ev.boardY;
				},
				onPointerUp() {
					void commitRasterLayer(state.boardId, layer.id);
				},
				getPreview() { return null; },
				getSelectionRect() { return null; }
			};
		}
	};
}

// ---------------------------------------------------------------------------
// Pen tool
// ---------------------------------------------------------------------------

export function createPenTool(): ToolHandler {
	const activeState = get(boardStore);
	const activeLayer = activeState.layers.find((layer) => layer.id === activeState.activeLayerId);
	if (activeLayer?.mode === 'raster') return createRasterBrushTool();

	return {
		id: 'pen',
		cursor: 'crosshair',
		onPointerDown(e) {
			const state = get(boardStore);
			const { zoom } = state.viewport;
			// The line of a pen is as wide as it was pressed, and has no dashes.
			const base = { ...makeBase(state.style, 'stroke', e.boardX, e.boardY, state.elements), strokeDash: undefined };
			const how = { zoom, soft: isSoft(state.style) };
			const MIN_POINT_DIST = 1.5 / Math.max(1, zoom); // thinning in board space
			const raw: Point[] = [{ x: e.boardX, y: e.boardY, pressure: e.pressure }];
			// Drawn the way the stored line will be, so that nothing changes when the pen is lifted.
			const smoothed = () => {
				const points = smoothStrokePoints(raw);
				return evenLine(points, base.strokeWidth, how) ?? { points };
			};
			let preview: StrokeElement = { ...base, ...smoothed() };

			return {
				onPointerMove(e) {
					const last = raw[raw.length - 1];
					const dx = e.boardX - last.x;
					const dy = e.boardY - last.y;
					if (dx * dx + dy * dy >= MIN_POINT_DIST * MIN_POINT_DIST) {
						raw.push({ x: e.boardX, y: e.boardY, pressure: e.pressure });
					}
					preview = { ...base, ...smoothed() };
				},
				onPointerUp() {
					const line = storedLine(smoothStrokePoints(raw), base.strokeWidth, how);
					const el: StrokeElement = { ...base, ...computeStrokeBBox(line.points), ...line };
					boardStore.addElement(el);
					preview = null as any;
				},
				getPreview() { return preview; },
				getSelectionRect() { return null; }
			};
		}
	};
}

function computeStrokeBBox(pts: Point[]): { x: number; y: number; width: number; height: number } {
	if (pts.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
	let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
	for (const p of pts) {
		if (p.x < minX) minX = p.x;
		if (p.y < minY) minY = p.y;
		if (p.x > maxX) maxX = p.x;
		if (p.y > maxY) maxY = p.y;
	}
	return { x: minX, y: minY, width: roundFine(maxX - minX), height: roundFine(maxY - minY) };
}

// ---------------------------------------------------------------------------
// Shape tools (line, rect, ellipse, arrow)
// ---------------------------------------------------------------------------

function createShapeTool(toolType: 'line' | 'rect' | 'ellipse' | 'arrow'): ToolHandler {
	return {
		id: toolType,
		cursor: 'crosshair',
		onPointerDown(e) {
			const state = get(boardStore);
			const base = makeBase(state.style, toolType, e.boardX, e.boardY, state.elements);
			if (toolType === 'rect') (base as any).borderRadius = typeof state.style.borderRadius === 'number' ? state.style.borderRadius : 0;
			if (toolType === 'arrow') (base as any).arrowHead = 'end';

			const startX = e.boardX;
			const startY = e.boardY;
			const round = roundFor(state.viewport.zoom);
			let preview: BoardElement = { ...base }, guides: Guide[] = [];
			const snap = toolType === 'line' || toolType === 'arrow' ? null : snapTo(state.elements, state.layers, new Set(), state.viewport.zoom);
			/** Less than this, on screen, is a click and not a drawing. */
			const tiny = 3 / state.viewport.zoom;
			/** The corner that is pulled. With Shift it is a square, and that stays one. */
			const corner = (ev: ToolPointerEvent): { boardX: number; boardY: number } => {
				guides = [];
				if (!snap || ev.shiftKey || !snapsNow(ev)) return ev;
				const { dx, dy, guides: lines } = snap({ x: ev.boardX, y: ev.boardY, width: 0, height: 0 }, [0], [0]);
				// It never snaps shut.
				const wide = Math.abs(ev.boardX + dx - startX) >= tiny, high = Math.abs(ev.boardY + dy - startY) >= tiny;
				guides = lines.filter(({ axis }) => axis === 'x' ? wide : high);
				return { boardX: ev.boardX + (wide ? dx : 0), boardY: ev.boardY + (high ? dy : 0) };
			};

			return {
				onPointerMove(ev) {
					const { boardX, boardY } = corner(ev);
					let w = boardX - startX;
					let h = boardY - startY;
					// Shift = constrain aspect ratio
					if (ev.shiftKey) {
						const size = Math.max(Math.abs(w), Math.abs(h));
						w = size * Math.sign(w || 1);
						h = size * Math.sign(h || 1);
					}
					if (toolType === 'line' || toolType === 'arrow') {
						preview = { ...base, width: w, height: h } as BoardElement;
					} else {
						const norm = normalizeRect(startX, startY, w, h);
						preview = { ...base, x: norm.x, y: norm.y, width: norm.width, height: norm.height } as BoardElement;
					}
				},
				onPointerUp(ev) {
					// Skip tiny accidental clicks
					if (Math.abs(ev.boardX - startX) < tiny && Math.abs(ev.boardY - startY) < tiny) return;
					const { boardX, boardY } = corner(ev);
					let w = boardX - startX;
					let h = boardY - startY;
					if (ev.shiftKey) {
						const size = Math.max(Math.abs(w), Math.abs(h));
						w = size * Math.sign(w || 1);
						h = size * Math.sign(h || 1);
					}
					const { x, y, width, height } = toolType === 'line' || toolType === 'arrow'
						? { x: startX, y: startY, width: w, height: h }
						: normalizeRect(startX, startY, w, h);
					boardStore.addElement({ ...base, x: round(x), y: round(y), width: round(width), height: round(height) } as BoardElement);
				},
				getPreview() { return preview; },
				getSelectionRect() { return null; },
				getGuides: () => guides
			};
		}
	};
}

export const createLineTool = () => createShapeTool('line');
export const createRectTool = () => createShapeTool('rect');
export const createEllipseTool = () => createShapeTool('ellipse');
export const createArrowTool = () => createShapeTool('arrow');

// ---------------------------------------------------------------------------
// Text tool
// ---------------------------------------------------------------------------

export interface TextPlacement {
	x: number;
	y: number;
	style: BoardStyle;
	elementId: string;
	maxZ: number;
	layerId: string;
}

let textPlacementCallback: ((placement: TextPlacement) => void) | null = null;

export function onTextPlacement(cb: (placement: TextPlacement) => void): () => void {
	textPlacementCallback = cb;
	return () => { textPlacementCallback = null; };
}

export function createTextTool(): ToolHandler {
	return {
		id: 'text',
		cursor: 'text',
		onPointerDown(e) {
			const state = get(boardStore);
			const activeLayerId = resolveWritableWhiteboardLayerId(state.layers, state.activeLayerId);
			const maxZ = state.elements
				.filter((element) => element.layerId === activeLayerId)
				.reduce((m, el) => Math.max(m, el.zIndex), 0);
			if (textPlacementCallback) {
				textPlacementCallback({
					x: e.boardX,
					y: e.boardY,
					style: { ...state.style },
					elementId: generateElementId(),
					maxZ: maxZ + 1,
					layerId: activeLayerId
				});
			}
			return null;
		}
	};
}

// ---------------------------------------------------------------------------
// Math tool
// ---------------------------------------------------------------------------

export interface MathPlacement {
	x: number;
	y: number;
	style: BoardStyle;
	elementId: string;
	maxZ: number;
	layerId: string;
}

let mathPlacementCallback: ((placement: MathPlacement) => void) | null = null;

export function onMathPlacement(cb: (placement: MathPlacement) => void): () => void {
	mathPlacementCallback = cb;
	return () => { mathPlacementCallback = null; };
}

export function createMathTool(): ToolHandler {
	return {
		id: 'math',
		cursor: 'text',
		onPointerDown(e) {
			const state = get(boardStore);
			const activeLayerId = resolveWritableWhiteboardLayerId(state.layers, state.activeLayerId);
			const maxZ = state.elements
				.filter((element) => element.layerId === activeLayerId)
				.reduce((m, el) => Math.max(m, el.zIndex), 0);
			if (mathPlacementCallback) {
				mathPlacementCallback({
					x: e.boardX,
					y: e.boardY,
					style: { ...state.style },
					elementId: generateElementId(),
					maxZ: maxZ + 1,
					layerId: activeLayerId
				});
			}
			return null;
		}
	};
}

/**
 * Build a MathElement at the given placement from LaTeX + font size. Width and
 * height come from measureMathElement so the element's bbox matches the
 * rendered glyph (selection, hit-testing, export). Warms the render cache.
 */
export function buildMathElement(placement: MathPlacement, latex: string, fontSize: number): MathElement {
	const trimmed = latex.trim();
	const size = measureMathElement(trimmed, fontSize);
	const style = placement.style;
	const el: MathElement = {
		id: placement.elementId,
		type: 'math',
		x: placement.x,
		y: placement.y,
		width: size.width,
		height: size.height,
		rotation: 0,
		zIndex: placement.maxZ,
		layerId: placement.layerId,
		opacity: typeof style.opacity === 'number' ? style.opacity : 1,
		strokeColor: style.strokeColor,
		strokeWidth: style.strokeWidth,
		fillColor: style.fillColor,
		createdBy: '',
		updatedAt: Date.now(),
		locked: false,
		latex: trimmed,
		fontSize
	};
	preloadMathElement(trimmed, fontSize);
	return el;
}

// ---------------------------------------------------------------------------
// Select tool
// ---------------------------------------------------------------------------

export function createSelectTool(): ToolHandler {
	return {
		id: 'select',
		cursor: 'default',
		onPointerDown(e) {
					const state = get(boardStore);
					const vp = state.viewport;

					// Check if clicking a resize/rotate handle on current selection
					if (state.selection.size > 0 && !get(lookOnly)) {
						const selectedEls = movableOf(state.elements).filter((el) => { const layer = state.layers.find(layer => layer.id === el.layerId); return state.selection.has(el.id) && !layer?.locked && !layer?.lockPosition && !layer?.lockPixels; });
						const frame = frameOf(selectedEls);
						if (frame) {
							const handles = getSelectionHandles(frame, vp);
							const hitHandle = hitTestHandle(handles, e.screenX, e.screenY, e.touch ? 44 : 22);
							if (hitHandle) {
								if (hitHandle.position === 'rotate') {
									return createRotateInteraction(selectedEls, frame, e);
								}
								return createResizeInteraction(selectedEls, frame, hitHandle.position, e);
							}
						}
					}

					// Hit test for element
			const tolerance = 6 / vp.zoom;
			const hit = pickElement(state.elements, e.boardX, e.boardY, tolerance, state.layers);

			if (hit) {
				// With Shift one more, or one less.
				const chosen = state.selection.has(hit.id);
				if (e.shiftKey) boardStore.toggleSelection(hit.id);
				else if (!chosen) boardStore.select([hit.id]);
				return get(lookOnly) || (e.shiftKey && chosen) ? null : createMoveInteraction(e);
			}

			// Empty click: start rubber band selection
			boardStore.clearSelection();
			return createRubberBandInteraction(e);
		}
	};
}

const lineOf = (el: BoardElement) => el.type === 'stroke' ? placeLine(el) : null;

/** Everything on it is moved so far. */
type Mover = (dx: number, dy: number) => Partial<BoardElement>;
function moverOf(el: BoardElement): Mover {
	const line = lineOf(el);
	return (dx, dy) => ({ x: roundFine(el.x + dx), y: roundFine(el.y + dy), ...line?.((p) => ({ x: p.x + dx, y: p.y + dy })) }) as Partial<BoardElement>;
}

/** What of the selection can be moved. */
function selectedToMove(): BoardElement[] {
	const { elements, selection, layers } = get(boardStore), hidden = new Set(layers.filter(({ visible }) => visible === false).map(({ id }) => id));
	return movableOf(elements).filter((el) => selection.has(el.id) && !el.locked && !hidden.has(el.layerId));
}

/** A step with an arrow key. `goesOn`: the key is still held, and one Undo takes back all of it. */
export function nudgeSelection(dx: number, dy: number, goesOn: boolean): boolean {
	const all = selectedToMove();
	if (!all.length) return false;
	if (!goesOn) boardStore.pushHistoryCheckpoint();
	boardStore.updateElementsBatch(all.map((el) => ({ id: el.id, partial: moverOf(el)(dx, dy) })), { recordHistory: false });
	return true;
}

export function alignSelection(axis: 'x' | 'y', mode: 'min' | 'center' | 'max'): void {
	const all = selectedToMove(), part = { min: 0, center: 0.5, max: 1 }[mode];
	if (all.length < 2) return;
	const at = all.map((el) => { const box = getElementBBox(el); return box[axis] + part * (axis === 'x' ? box.width : box.height); });
	const to = mode === 'min' ? Math.min(...at) : mode === 'max' ? Math.max(...at) : at.reduce((sum, one) => sum + one, 0) / at.length;
	boardStore.updateElementsBatch(all.map((el, index) => ({ id: el.id, partial: moverOf(el)(axis === 'x' ? to - at[index] : 0, axis === 'y' ? to - at[index] : 0) })));
}

/** So far the pointer goes, on screen, before a press is a drag. A click with an unsteady hand moves nothing. */
const STILL = 2;

/** Changes the selection once per frame while the pointer moves, and all of it is one step to take back. */
function dragging(from: ToolPointerEvent, change: (e: ToolPointerEvent) => BatchEntry[]): ToolInteraction {
	let started = false, pending: BatchEntry[] = [], frame: number | null = null;
	const flush = () => {
		frame = null;
		if (pending.length) boardStore.updateElementsBatch(pending, { recordHistory: false });
		pending = [];
	};
	return {
		onPointerMove(e) {
			if (!started) {
				if (Math.hypot(e.screenX - from.screenX, e.screenY - from.screenY) < STILL) return;
				boardStore.pushHistoryCheckpoint();
				started = true;
			}
			pending = change(e);
			frame ??= requestAnimationFrame(flush);
		},
		onPointerUp() {
			if (frame !== null) cancelAnimationFrame(frame);
			flush();
		},
		stop() {
			if (frame !== null) cancelAnimationFrame(frame);
			frame = null;
			pending = [];
		},
		getPreview() { return null; },
		getSelectionRect() { return null; }
	};
}

export function createMoveInteraction(startEvent: ToolPointerEvent): ToolInteraction {
	const { elements, layers, selection, viewport: { zoom } } = get(boardStore), round = roundFor(zoom);
	const moved = selectedToMove(), all = moved.map((el) => ({ id: el.id, move: moverOf(el) }));
	const box = moved.some(canSnap) ? getSelectionBBox(moved) : null, snap = box && snapTo(elements, layers, selection, zoom);
	let guides: Guide[] = [];
	const drag = dragging(startEvent, (e) => {
		let dx = round(e.boardX - startEvent.boardX), dy = round(e.boardY - startEvent.boardY);
		guides = [];
		if (box && snap && snapsNow(e)) {
			const snapped = snap({ ...box, x: box.x + dx, y: box.y + dy });
			[dx, dy, guides] = [dx + snapped.dx, dy + snapped.dy, snapped.guides];
		}
		return all.map(({ id, move }) => ({ id, partial: move(dx, dy) }));
	});
	return { ...drag, getGuides: () => guides };
}

/** Letters do not stretch. They get larger and smaller, with their box. */
const LETTERS: ReadonlySet<string> = new Set(['text', 'code', 'math']);
/** Nothing gets smaller than this by its handles. */
const LEAST_SIZE = 8;
/** And letters not smaller than this. */
const LEAST_LETTERS = 4;
const letterSize = (el: BoardElement): number => (el as TextElement).fontSize || (el.type === 'code' ? 13 : 16);

function createResizeInteraction(selectedEls: BoardElement[], frame: Frame, handle: HandlePosition, startEvent: ToolPointerEvent): ToolInteraction {
	const { angle = 0, width, height } = frame, middle = middleOf(frame), none = { x: 0, y: 0 };
	const toX = handle.includes('e') ? 1 : handle.includes('w') ? -1 : 0, toY = handle.includes('s') ? 1 : handle.includes('n') ? -1 : 0;
	// Something turned in a group would come out slanted if only one side got longer.
	const asOne = (toX !== 0 && toY !== 0) || (selectedEls.length > 1 ? selectedEls.some((el) => angleOf(el)) : LETTERS.has(selectedEls[0].type));
	const all = selectedEls.map((el) => ({ el, line: lineOf(el) }));
	const legible = Math.max(0, ...selectedEls.filter(({ type }) => LETTERS.has(type)).map((el) => Math.min(1, LEAST_LETTERS / letterSize(el))));
	const { elements, layers, selection, viewport: { zoom } } = get(boardStore);
	const snap = angle || !selectedEls.some(canSnap) ? null : snapTo(elements, layers, selection, zoom);
	let guides: Guide[] = [];

	const drag = dragging(startEvent, (e) => {
		// Along the sides of the frame, however it is turned.
		const pulled = turned({ x: e.boardX - startEvent.boardX, y: e.boardY - startEvent.boardY }, none, -angle);
		guides = [];
		const least = (side: number) => Math.min(1, LEAST_SIZE / side);
		let byX = toX && width ? Math.max(least(width), (width + toX * pulled.x) / width) : 1;
		let byY = toY && height ? Math.max(least(height), (height + toY * pulled.y) / height) : 1;
		if (asOne || e.shiftKey) {
			// Where the pointer is along the diagonal, or along the one side.
			const along = !toX ? byY : !toY ? byX : (byX * width ** 2 + byY * height ** 2) / (width ** 2 + height ** 2) || 1;
			byX = byY = Math.max(legible, along);
		}
		if (snap && snapsNow(e)) {
			const w = width * byX, h = height * byY, x = toX < 0 ? frame.x + width - w : frame.x, y = toY < 0 ? frame.y + height - h : frame.y;
			const onX = toX && width ? snap({ x: toX > 0 ? x + w : x, y, width: 0, height: h }, [0], []) : null;
			const onY = toY && height ? snap({ x, y: toY > 0 ? y + h : y, width: w, height: 0 }, [], [0]) : null;
			// The side that is pulled snaps. Of a corner only the nearer one of its two does: the other follows.
			const nearX = !!onX?.guides.length && !(onY?.guides.length && Math.abs(onY.dy) < Math.abs(onX.dx)), one = nearX ? onX : onY;
			const by = !one?.guides.length ? 0 : nearX ? (w + toX * one.dx) / width : (h + toY * one.dy) / height;
			if (one && by >= least(nearX ? width : height) && by >= legible) {
				if (nearX || asOne || e.shiftKey) byX = by;
				if (!nearX || asOne || e.shiftKey) byY = by;
				guides = one.guides;
			}
		}
		// The side across from the handle stays where it is.
		const fixed = turned({ x: middle.x - toX * width / 2, y: middle.y - toY * height / 2 }, middle, angle);
		const place = (p: { x: number; y: number }) => {
			const from = turned(p, fixed, -angle);
			return turned({ x: fixed.x + (from.x - fixed.x) * byX, y: fixed.y + (from.y - fixed.y) * byY }, fixed, angle);
		};
		return all.map(({ el, line }) => {
			if (line) {
				const { points, ...more } = line(place);
				return { id: el.id, partial: { ...computeStrokeBBox(points!), ...more, points } as Partial<BoardElement> };
			}
			if (el.type === 'line' || el.type === 'arrow') return { id: el.id, partial: withEnds(el, place) };
			const stiff = LETTERS.has(el.type) && byX !== byY, to = place(middleOf(el));
			const w = el.width * (stiff ? 1 : byX), h = el.height * (stiff ? 1 : byY);
			const partial: Record<string, number> = { x: roundFine(to.x - w / 2), y: roundFine(to.y - h / 2), width: roundFine(w), height: roundFine(h) };
			if (LETTERS.has(el.type) && !stiff) partial.fontSize = roundFine(letterSize(el) * byX);
			return { id: el.id, partial: partial as Partial<BoardElement> };
		});
	});
	return { ...drag, getGuides: () => guides };
}

/** A line or an arrow whose two ends go somewhere else. */
function withEnds(el: BoardElement, place: (p: { x: number; y: number }) => { x: number; y: number }): Partial<BoardElement> {
	const from = place(el), to = place({ x: el.x + el.width, y: el.y + el.height });
	return { x: roundFine(from.x), y: roundFine(from.y), width: roundFine(to.x - from.x), height: roundFine(to.y - from.y) };
}

function createRotateInteraction(selectedEls: BoardElement[], frame: Frame, startEvent: ToolPointerEvent): ToolInteraction {
	const middle = middleOf(frame), { angle = 0 } = frame;
	const towards = (e: ToolPointerEvent) => Math.atan2(e.boardY - middle.y, e.boardX - middle.x), began = towards(startEvent);
	const all = selectedEls.map((el) => ({ el, line: lineOf(el) }));

	return dragging(startEvent, (e) => {
		let by = towards(e) - began;
		// With Shift in steps of 15 degrees, counted from upright.
		const step = Math.PI / 12;
		if (e.shiftKey) by = Math.round((angle + by) / step) * step - angle;
		const place = (p: { x: number; y: number }) => turned(p, middle, by);
		return all.map(({ el, line }) => {
			if (line) {
				const { points, ...more } = line(place);
				return { id: el.id, partial: { ...computeStrokeBBox(points!), ...more, points } as Partial<BoardElement> };
			}
			if (el.type === 'line' || el.type === 'arrow') return { id: el.id, partial: withEnds(el, place) };
			const from = middleOf(el), to = place(from);
			const partial: Partial<BoardElement> = { x: roundFine(el.x + to.x - from.x), y: roundFine(el.y + to.y - from.y) };
			// A part of a flow map goes along and stays upright.
			if (el.type !== 'flow-node') partial.angle = roundAngle(upTo(angleOf(el) + by));
			return { id: el.id, partial };
		});
	});
}

/** Fine enough that the far end of something large stays in its place. */
const roundAngle = (angle: number): number => Math.round(angle * 1e5) / 1e5;

/** The same direction as an angle from minus half a turn to half a turn. */
const upTo = (angle: number): number => Math.atan2(Math.sin(angle), Math.cos(angle));

function createRubberBandInteraction(startEvent: ToolPointerEvent): ToolInteraction {
	const startBX = startEvent.boardX;
	const startBY = startEvent.boardY;
	let rect: BBox | null = null;

	return {
		onPointerMove(e) {
			rect = normalizeRect(startBX, startBY, e.boardX - startBX, e.boardY - startBY);
			// Select all elements inside the rect
			const state = get(boardStore);
			const ids: string[] = [];
			for (const el of placeFlowLinks(state.elements)) {
				const layer = state.layers.find((candidate) => candidate.id === el.layerId);
				if (el.locked || layer?.locked || layer?.lockPosition || layer?.lockPixels || layer?.visible === false) continue;
				const bb = getElementBBox(el);
				if (
					bb.x >= rect.x && bb.y >= rect.y &&
					bb.x + bb.width <= rect.x + rect.width &&
					bb.y + bb.height <= rect.y + rect.height
				) {
					ids.push(el.id);
				}
			}
			boardStore.select(ids);
		},
		onPointerUp() {
			rect = null;
		},
		getPreview() { return null; },
		getSelectionRect() { return rect; }
	};
}

// ---------------------------------------------------------------------------
// Pan tool
// ---------------------------------------------------------------------------

export function createPanTool(): ToolHandler {
	return {
		id: 'pan',
		cursor: 'grab',
		onPointerDown(e) {
			let lastSX = e.screenX;
			let lastSY = e.screenY;

			return {
				onPointerMove(ev) {
					const state = get(boardStore);
					const dx = (ev.screenX - lastSX) / state.viewport.zoom;
					const dy = (ev.screenY - lastSY) / state.viewport.zoom;
					lastSX = ev.screenX;
					lastSY = ev.screenY;
					boardStore.panBy(-dx, -dy);
				},
				onPointerUp() {},
				getPreview() { return null; },
				getSelectionRect() { return null; }
			};
		}
	};
}

// ---------------------------------------------------------------------------
// Eraser tool
// ---------------------------------------------------------------------------

function createRasterEraserTool(): ToolHandler {
	return {
		id: 'eraser',
		cursor: 'cell',
		onPointerDown(e) {
			const state = get(boardStore);
			const layer = state.layers.find((candidate) => candidate.id === state.activeLayerId);
			if (!layer || layer.mode !== 'raster') return null;
			const size = Math.max(4, state.style.strokeWidth || 1);
			const hardness = state.style.hardness ?? 1;
			const opacity = state.style.opacity ?? 1;
			let lastX = e.boardX;
			let lastY = e.boardY;
			beginRasterStroke(layer.id);
			paintRasterDab(layer.id, lastX, lastY, size, '#000', opacity, hardness, e.pressure, true);
			return {
				onPointerMove(ev) {
					paintRasterSegment(layer.id, lastX, lastY, ev.boardX, ev.boardY, size, '#000', opacity, hardness, ev.pressure, true);
					lastX = ev.boardX;
					lastY = ev.boardY;
				},
				onPointerUp() { void commitRasterLayer(state.boardId, layer.id); },
				getPreview() { return null; },
				getSelectionRect() { return null; }
			};
		}
	};
}

/** How far around the pointer it erases, in pixels of the screen. */
const ERASER_RADIUS = 20;

export function createEraserTool(): ToolHandler {
	const activeState = get(boardStore);
	const activeLayer = activeState.layers.find((layer) => layer.id === activeState.activeLayerId);
	if (activeLayer?.mode === 'raster') return createRasterEraserTool();
	return {
		id: 'eraser',
		cursor: 'cell',
		onPointerDown(e) {
			// Whatever one sweep erases comes back in one step.
			boardStore.pushHistoryCheckpoint();
			// Touching a shape deletes the whole element. What is hidden cannot be touched.
			const erase = ({ boardX, boardY }: ToolPointerEvent) => {
				const state = get(boardStore);
				const hidden = new Set(state.layers.filter((layer) => layer.visible === false).map((layer) => layer.id));
				const touched = placeFlowLinks(state.elements)
					.filter((el) => !el.locked && !hidden.has(el.layerId) && hitTestElement(el, boardX, boardY, ERASER_RADIUS / state.viewport.zoom));
				if (touched.length > 0) boardStore.deleteElements(touched.map((el) => el.id), { recordHistory: false });
			};
			erase(e);
			return {
				onPointerMove: erase,
				onPointerUp() {},
				getPreview() { return null; },
				getSelectionRect() { return null; }
			};
		}
	};
}

// ---------------------------------------------------------------------------
// Tool registry
// ---------------------------------------------------------------------------

export function getToolHandler(toolType: ToolType | 'math'): ToolHandler {
	switch (toolType) {
		case 'pen': return createPenTool();
		case 'line': return createLineTool();
		case 'rect': return createRectTool();
		case 'ellipse': return createEllipseTool();
		case 'arrow': return createArrowTool();
		case 'text': return createTextTool();
		case 'math': return createMathTool();
		case 'flow': return createFlowTool(createMoveInteraction);
		case 'eraser': return createEraserTool();
		case 'select': return createSelectTool();
		case 'pan': return createPanTool();
		default: return createPenTool();
	}
}
