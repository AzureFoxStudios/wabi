import type { WhiteboardViewport } from './boardTypes';
import type { WhiteboardLayer } from './boardTypes';
import type { BoardElement, Point } from './elementTypes';
import { sortWhiteboardLayers } from './layers';
import { distToFlowCurve, flowCurveOf, flowLabelSpot, flowLinkLabelHalfWidth, isFlowLink, onFlowSign, placeFlowLinks } from './flowMap';

// ---------------------------------------------------------------------------
// Viewport transforms
// ---------------------------------------------------------------------------

export function boardToScreen(bx: number, by: number, vp: WhiteboardViewport): { x: number; y: number } {
	return { x: (bx - vp.x) * vp.zoom, y: (by - vp.y) * vp.zoom };
}

export function screenToBoard(sx: number, sy: number, vp: WhiteboardViewport): { x: number; y: number } {
	return { x: sx / vp.zoom + vp.x, y: sy / vp.zoom + vp.y };
}

// ---------------------------------------------------------------------------
// Bounding boxes
// ---------------------------------------------------------------------------

export interface BBox {
	x: number;
	y: number;
	width: number;
	height: number;
}

type Spot = { x: number; y: number };

const TURNS: ReadonlySet<string> = new Set(['rect', 'ellipse', 'text', 'code', 'image', 'math']);
/** How far it is drawn turned around its middle. */
export const angleOf = (el: BoardElement): number => TURNS.has(el.type) && Number.isFinite(el.angle) ? el.angle! : 0;
export const middleOf = ({ x, y, width, height }: BBox): Spot => ({ x: x + width / 2, y: y + height / 2 });

/** Where a place goes when everything turns around `middle`. */
export function turned({ x, y }: Spot, middle: Spot, angle: number): Spot {
	const cos = Math.cos(angle), sin = Math.sin(angle), dx = x - middle.x, dy = y - middle.y;
	return { x: middle.x + dx * cos - dy * sin, y: middle.y + dx * sin + dy * cos };
}

/** The box a thing fills before it is turned. A line can go up or to the left, its box does not. */
function boxOf(el: BoardElement): BBox {
	if (el.type === 'stroke' && el.points.length > 0) {
		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		for (const p of el.points) {
			if (p.x < minX) minX = p.x;
			if (p.y < minY) minY = p.y;
			if (p.x > maxX) maxX = p.x;
			if (p.y > maxY) maxY = p.y;
		}
		return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
	}
	return normalizeRect(el.x, el.y, el.width || 0, el.height || 0);
}

/** The upright box around a thing, as it is on the board. */
export function getElementBBox(el: BoardElement): BBox {
	const box = boxOf(el), angle = angleOf(el);
	if (!angle) return box;
	const cos = Math.abs(Math.cos(angle)), sin = Math.abs(Math.sin(angle)), middle = middleOf(box);
	const width = box.width * cos + box.height * sin, height = box.width * sin + box.height * cos;
	return { x: middle.x - width / 2, y: middle.y - height / 2, width, height };
}

export function getSelectionBBox(elements: BoardElement[]): BBox | null {
	if (elements.length === 0) return null;
	let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
	for (const el of elements) {
		const b = getElementBBox(el);
		if (b.x < minX) minX = b.x;
		if (b.y < minY) minY = b.y;
		if (b.x + b.width > maxX) maxX = b.x + b.width;
		if (b.y + b.height > maxY) maxY = b.y + b.height;
	}
	return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

// ---------------------------------------------------------------------------
// Hit testing
// ---------------------------------------------------------------------------

export function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
	const dx = bx - ax;
	const dy = by - ay;
	const lenSq = dx * dx + dy * dy;
	if (lenSq === 0) return Math.hypot(px - ax, py - ay);
	let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
	t = Math.max(0, Math.min(1, t));
	return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export function hitTestElement(el: BoardElement, px: number, py: number, tolerance: number): boolean {
	if (el.type === 'stroke') {
		const pts = el.points;
		for (let i = 0; i < pts.length - 1; i++) {
			if (distToSegment(px, py, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y) <= tolerance) {
				return true;
			}
		}
		if (pts.length === 1 && Math.hypot(px - pts[0].x, py - pts[0].y) <= tolerance) {
			return true;
		}
		return false;
	}

	// For line/arrow, test against the line segment
	if (el.type === 'line' || el.type === 'arrow') {
		const x2 = el.x + el.width;
		const y2 = el.y + el.height;
		return distToSegment(px, py, el.x, el.y, x2, y2) <= tolerance;
	}

	// A link is its line and its number. One that was not laid out is not on the board.
	if (el.type === 'flow-link') {
		const curve = flowCurveOf(el);
		if (!curve) return false;
		const half = flowLinkLabelHalfWidth(el), words = flowLabelSpot(curve, half);
		if (half && Math.abs(px - words.x) <= half + tolerance && Math.abs(py - words.y) <= 8 + tolerance) return true;
		return distToFlowCurve(curve, px, py) <= tolerance;
	}

	// For shapes with fill, test their box
	const bbox = boxOf(el), angle = angleOf(el);
	if (angle) ({ x: px, y: py } = turned({ x: px, y: py }, middleOf(bbox), -angle));
	// The name of a flow part stands partly outside its box, and it is as good to press as the sign.
	const pad = tolerance, high = pad + (el.type === 'flow-node' ? 14 : 0);
	return (
		px >= bbox.x - pad &&
		px <= bbox.x + bbox.width + pad &&
		py >= bbox.y - high &&
		py <= bbox.y + bbox.height + high
	);
}

export function pickElement(
	elements: BoardElement[],
	px: number,
	py: number,
	tolerance: number,
	layers: WhiteboardLayer[] = []
): BoardElement | null {
	let best: BoardElement | null = null;
	let bestLayer = -1, bestZ = -Infinity;
	const sorted = sortWhiteboardLayers(layers);
	const onSign = onFlowSign(elements, px, py);
	for (const el of placeFlowLinks(elements)) {
		// From far away the ends of a link reach over the signs it joins, and nobody could get hold of those.
		if (el.locked || (onSign && isFlowLink(el))) continue;
		const at = sorted.findIndex((candidate) => candidate.id === el.layerId), layer = sorted[at];
		if (layer && (layer.visible === false || layer.lockPosition || layer.lockPixels || layer.locked)) continue;
		// What lies on top is what one sees there: first the layer counts, then the place in it.
		if ((at > bestLayer || (at === bestLayer && el.zIndex > bestZ)) && hitTestElement(el, px, py, tolerance)) {
			best = el;
			bestLayer = at;
			bestZ = el.zIndex;
		}
	}
	return best && isFlowLink(best) ? elements.find((el) => el.id === best!.id) ?? null : best;
}

/** What of a selection can be moved, sized and turned. Links go where their parts go. */
export const movableOf = (selected: BoardElement[]): BoardElement[] => selected.filter((el) => !isFlowLink(el));

// ---------------------------------------------------------------------------
// Selection handles
// ---------------------------------------------------------------------------

export type HandlePosition = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'rotate';

export interface Handle {
	position: HandlePosition;
	x: number;
	y: number;
}

/** The frame around what is selected. One thing alone has it turned the way it is turned itself. */
export interface Frame extends BBox {
	angle?: number;
}

export function frameOf(selected: BoardElement[]): Frame | null {
	const [only, ...others] = selected;
	return only && !others.length && angleOf(only) ? { ...boxOf(only), angle: angleOf(only) } : getSelectionBBox(selected);
}

/** A handle is caught this far from its middle. */
const REACH = 11;
/** Between the handles of a small thing there has to be room to take hold of the thing itself. */
const LEAST_SIDE = 2 * REACH + 16;

export function getSelectionHandles(frame: Frame, vp: WhiteboardViewport): Handle[] {
	const { zoom } = vp, { angle = 0 } = frame, middle = boardToScreen(frame.x + frame.width / 2, frame.y + frame.height / 2, vp);
	const w = Math.max(LEAST_SIDE, frame.width * zoom) / 2, h = Math.max(LEAST_SIDE, frame.height * zoom) / 2;
	const at = (position: HandlePosition, x: number, y: number): Handle => ({ position, ...turned({ x: middle.x + x, y: middle.y + y }, middle, angle) });
	return [
		at('nw', -w, -h), at('n', 0, -h), at('ne', w, -h), at('e', w, 0), at('se', w, h), at('s', 0, h), at('sw', -w, h), at('w', -w, 0),
		at('rotate', 0, -h - 30)
	];
}

const AROUND: HandlePosition[] = ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'];
const ARROWS = ['ns-resize', 'nesw-resize', 'ew-resize', 'nwse-resize'];
/** The arrow over a handle points the way it is pulled, also on something that is turned. The one that turns has none of its own. */
export const handleCursor = (position: Exclude<HandlePosition, 'rotate'>, angle = 0): string =>
	ARROWS[(((AROUND.indexOf(position) + Math.round(angle / (Math.PI / 4))) % 4) + 4) % 4];

export function hitTestHandle(handles: Handle[], sx: number, sy: number, size: number): Handle | null {
	let best: Handle | null = null;
	let bestDist = Infinity;
	const [a, b] = [handles.find(({ position }) => position === 'nw'), handles.find(({ position }) => position === 'se')];
	for (const h of handles) {
		const dist = Math.hypot(sx - h.x, sy - h.y);
		// A finger catches it from further away, but not so far that a small thing itself can no longer be taken hold of.
		const toMiddle = a && b ? Math.hypot(h.x - (a.x + b.x) / 2, h.y - (a.y + b.y) / 2) : Infinity;
		const radius = Math.max(REACH, Math.min(size / 2, toMiddle / 2));
		if (dist <= radius && dist < bestDist) {
			best = h;
			bestDist = dist;
		}
	}
	return best;
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

export function normalizeRect(x: number, y: number, w: number, h: number): BBox {
	return {
		x: w < 0 ? x + w : x,
		y: h < 0 ? y + h : y,
		width: Math.abs(w),
		height: Math.abs(h)
	};
}

/** Small enough for things that lie 40,000 apart to be on one screen. */
export const LEAST_ZOOM = 0.02;

export function clampZoom(zoom: number): number {
	return Math.max(LEAST_ZOOM, Math.min(10, zoom));
}
