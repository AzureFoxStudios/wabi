import { get } from 'svelte/store';
import type { BoardElement, Point, StrokeElement, MathElement } from './elementTypes';
import { generateElementId } from './elementTypes';
import { boardStore, lookOnly, type BoardStyle, type ToolType } from './boardStore';
import {
	pickElement,
	hitTestElement,
	hitTestHandle,
	getSelectionHandles,
	getSelectionBBox,
	getElementBBox,
	movableOf,
	normalizeRect,
	type HandlePosition,
	type BBox
} from './coords';
import { isFlowLink, placeFlowLinks } from './flowMap';
import { createFlowTool } from './flowTool';
import { resolveWritableWhiteboardLayerId } from './layers';
import { beginRasterStroke, commitRasterLayer, paintRasterDab, paintRasterSegment } from './rasterLayers';
import { measureMathElement, preloadMathElement } from './mathRender';
import { evenLine, isSoft, placeLine, roundFine, roundFor, smoothStrokePoints, storedLine } from './penLine';

// ---------------------------------------------------------------------------
// Tool event / interaction interfaces
// ---------------------------------------------------------------------------

export interface ToolPointerEvent {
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
	getPreview(): BoardElement | null;
	getSelectionRect(): BBox | null;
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
			const base = makeBase(state.style, 'stroke', e.boardX, e.boardY, state.elements);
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
			let preview: BoardElement = { ...base };

			return {
				onPointerMove(ev) {
					let w = ev.boardX - startX;
					let h = ev.boardY - startY;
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
					let w = ev.boardX - startX;
					let h = ev.boardY - startY;
					if (ev.shiftKey) {
						const size = Math.max(Math.abs(w), Math.abs(h));
						w = size * Math.sign(w || 1);
						h = size * Math.sign(h || 1);
					}
					// Skip tiny accidental clicks
					if (Math.abs(w) < 3 && Math.abs(h) < 3) return;

					const { x, y, width, height } = toolType === 'line' || toolType === 'arrow'
						? { x: startX, y: startY, width: w, height: h }
						: normalizeRect(startX, startY, w, h);
					boardStore.addElement({ ...base, x: round(x), y: round(y), width: round(width), height: round(height) } as BoardElement);
				},
				getPreview() { return preview; },
				getSelectionRect() { return null; }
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
						const selBBox = getSelectionBBox(selectedEls);
						if (selBBox) {
							const handles = getSelectionHandles(selBBox, vp, 12);
							const hitHandle = hitTestHandle(handles, e.screenX, e.screenY, 22);
							if (hitHandle) {
								if (hitHandle.position === 'rotate') {
									return createRotateInteraction(selectedEls, selBBox, e);
								}
								return createResizeInteraction(selectedEls, selBBox, hitHandle.position, e);
							}
						}
					}

					// Hit test for element
			const tolerance = 6 / vp.zoom;
			const hit = pickElement(state.elements, e.boardX, e.boardY, tolerance, state.layers);

			if (hit) {
				// Select and start move
				if (!state.selection.has(hit.id)) {
					if (e.shiftKey) {
						boardStore.toggleSelection(hit.id);
					} else {
						boardStore.select([hit.id]);
					}
				}
				return get(lookOnly) ? null : createMoveInteraction(e);
			}

			// Empty click: start rubber band selection
			boardStore.clearSelection();
			return createRubberBandInteraction(e);
		}
	};
}

const lineOf = (el: BoardElement) => el.type === 'stroke' ? placeLine(el) : null;

export function createMoveInteraction(startEvent: ToolPointerEvent): ToolInteraction {
	let baseline: Map<string, { x: number; y: number; line: ReturnType<typeof lineOf> }> | null = null;
	const round = roundFor(get(boardStore).viewport.zoom);
	let pending: Array<{ id: string; partial: Partial<BoardElement> }> = [];
	let rafId: number | null = null;

	function flush() {
		rafId = null;
		if (pending.length === 0) return;
		boardStore.updateElementsBatch(pending, { recordHistory: false });
		pending = [];
	}
	function schedule() {
		if (rafId == null) rafId = requestAnimationFrame(flush);
	}

	return {
		onPointerMove(e) {
			const totalDx = round(e.boardX - startEvent.boardX);
			const totalDy = round(e.boardY - startEvent.boardY);
			if (!baseline) {
				if (!totalDx && !totalDy) return;
				boardStore.pushHistoryCheckpoint();
				const state = get(boardStore);
				baseline = new Map();
				for (const id of state.selection) {
					const el = state.elements.find((x) => x.id === id);
					if (!el || isFlowLink(el)) continue;
					baseline.set(id, { x: el.x, y: el.y, line: lineOf(el) });
				}
			}

			pending = [];
			for (const [id, { x, y, line }] of baseline) {
				const partial = { x: roundFine(x + totalDx), y: roundFine(y + totalDy), ...line?.((p) => ({ x: p.x + totalDx, y: p.y + totalDy })) };
				pending.push({ id, partial: partial as Partial<BoardElement> });
			}
			schedule();
		},
		onPointerUp() {
			if (rafId != null) {
				cancelAnimationFrame(rafId);
				rafId = null;
			}
			flush();
		},
		getPreview() { return null; },
		getSelectionRect() { return null; }
	};
}

function createResizeInteraction(
	selectedEls: BoardElement[],
	origBBox: BBox,
	handle: HandlePosition,
	startEvent: ToolPointerEvent
): ToolInteraction {
	const startBX = startEvent.boardX;
	const startBY = startEvent.boardY;
	const origX = origBBox.x;
	const origY = origBBox.y;
	const origW = origBBox.width;
	const origH = origBBox.height;
	let didStartResize = false;

	// Snapshot original positions relative to selection bbox
	const origPositions = selectedEls.map((el) => ({
		id: el.id,
		type: el.type,
		originalX: el.x,
		originalY: el.y,
		originalWidth: el.width,
		originalHeight: el.height,
		line: lineOf(el),
		relX: (el.x - origX) / (origW || 1),
		relY: (el.y - origY) / (origH || 1),
		relW: el.width / (origW || 1),
		relH: el.height / (origH || 1)
	}));

	let pending: Array<{ id: string; partial: Partial<BoardElement> }> = [];
	let rafId: number | null = null;

	function flush() {
		rafId = null;
		if (pending.length === 0) return;
		boardStore.updateElementsBatch(pending, { recordHistory: false });
		pending = [];
	}
	function schedule() {
		if (rafId == null) rafId = requestAnimationFrame(flush);
	}

	return {
		onPointerMove(e) {
			const dx = e.boardX - startBX;
			const dy = e.boardY - startBY;
			if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) return;
			if (!didStartResize) {
				boardStore.pushHistoryCheckpoint();
				didStartResize = true;
			}

			// Shift = uniform scale
			const uniformScale = e.shiftKey || handle === 'se' || handle === 'sw' || handle === 'ne' || handle === 'nw';

			let newX = origX, newY = origY, newW = origW, newH = origH;

			if (handle.includes('e')) newW = origW + dx;
			if (handle.includes('w')) { newX = origX + dx; newW = origW - dx; }
			if (handle.includes('s')) newH = origH + dy;
			if (handle.includes('n')) { newY = origY + dy; newH = origH - dy; }

			// Shift-drag corner handle: uniform scale
			if (uniformScale && (handle === 'se' || handle === 'sw' || handle === 'ne' || handle === 'nw')) {
				// Use the dominant axis for uniform scaling
				const scaleW = origW ? newW / origW : 0, scaleH = origH ? newH / origH : 0;
				const primaryScale = Math.abs(scaleW) > Math.abs(scaleH) ? scaleW : scaleH;
				if (handle.startsWith('w')) { newX = origX + origW * (1 - primaryScale); }
				if (handle.startsWith('n')) { newY = origY + origH * (1 - primaryScale); }
				newW = origW * primaryScale;
				newH = origH * primaryScale;
			}

			// A line straight up or straight across has nothing to size the other way.
			if (!origW) { newX = origX; newW = 0; }
			else if (newW < 8) { if (handle.includes('w')) newX = origX + origW - 8; newW = 8; }
			if (!origH) { newY = origY; newH = 0; }
			else if (newH < 8) { if (handle.includes('n')) newY = origY + origH - 8; newH = 8; }

			// Apply scaled positions to all selected elements
			pending = [];
			for (const orig of origPositions) {
				const nextX = roundFine(newX + orig.relX * newW);
				const nextY = roundFine(newY + orig.relY * newH);
				const nextWidth = roundFine(orig.relW * newW);
				const nextHeight = roundFine(orig.relH * newH);
				if (orig.line) {
					const scaleX = origW === 0 ? 1 : newW / origW;
					const scaleY = origH === 0 ? 1 : newH / origH;
					pending.push({
						id: orig.id,
						partial: {
							x: nextX,
							y: nextY,
							width: nextWidth,
							height: nextHeight,
							...orig.line((point) => ({
								x: newX + (point.x - origX) * scaleX,
								y: newY + (point.y - origY) * scaleY
							}))
						} as Partial<BoardElement>
					});
					continue;
				}
				pending.push({
					id: orig.id,
					partial: {
						x: nextX,
						y: nextY,
						width: nextWidth,
						height: nextHeight
					}
				});
			}
			schedule();
		},
		onPointerUp() {
			if (rafId != null) {
				cancelAnimationFrame(rafId);
				rafId = null;
			}
			flush();
		},
		getPreview() { return null; },
		getSelectionRect() { return null; }
	};
}

function createRotateInteraction(
	selectedEls: BoardElement[],
	origBBox: BBox,
	startEvent: ToolPointerEvent
): ToolInteraction {
	const startBX = startEvent.boardX;
	const startBY = startEvent.boardY;
	const origCX = origBBox.x + origBBox.width / 2;
	const origCY = origBBox.y + origBBox.height / 2;
	const startScreenX = startEvent.screenX;
	const startScreenY = startEvent.screenY;
	const state = get(boardStore);
	const vp = state.viewport;
	const startAngle = Math.atan2(startScreenY - vp.y - origCY * vp.zoom, startScreenX - vp.x - origCX * vp.zoom);
	let didStartRotate = false;
	const origLines = selectedEls.map(lineOf);
	let pending: Array<{ id: string; partial: Partial<BoardElement> }> = [];
	let rafId: number | null = null;

	function flush() {
		rafId = null;
		if (pending.length === 0) return;
		boardStore.updateElementsBatch(pending, { recordHistory: false });
		pending = [];
	}
	function schedule() {
		if (rafId == null) rafId = requestAnimationFrame(flush);
	}

	return {
		onPointerMove(e) {
			if (!didStartRotate) {
				boardStore.pushHistoryCheckpoint();
				didStartRotate = true;
			}
			const dx = e.screenX - startScreenX;
			const dy = e.screenY - startScreenY;
			if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
			const currentAngle = Math.atan2(e.screenY - vp.y - origCY * vp.zoom, e.screenX - vp.x - origCX * vp.zoom);
			let deltaAngle = currentAngle - startAngle;
			// Snap to 15-degree increments when shift is held
			if (e.shiftKey) {
				const snap = Math.PI / 12; // 15 degrees
				deltaAngle = Math.round(deltaAngle / snap) * snap;
			}
			const cos = Math.cos(deltaAngle);
			const sin = Math.sin(deltaAngle);
			pending = [];
			const turned = (p: { x: number; y: number }) => ({
				x: origCX + (p.x - origCX) * cos - (p.y - origCY) * sin,
				y: origCY + (p.x - origCX) * sin + (p.y - origCY) * cos
			});
			for (const [index, el] of selectedEls.entries()) {
				const { x, y } = turned(el);
				const partial = { x: roundFine(x), y: roundFine(y), rotation: (el.rotation || 0) + deltaAngle, ...origLines[index]?.(turned) };
				pending.push({ id: el.id, partial: partial as Partial<BoardElement> });
			}
			schedule();
		},
		onPointerUp() {
			if (rafId != null) {
				cancelAnimationFrame(rafId);
				rafId = null;
			}
			flush();
		},
		getPreview() { return null; },
		getSelectionRect() { return null; }
	};
}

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
