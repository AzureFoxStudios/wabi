import { replacementUrl, shownUrl, signedUploadUrl } from '../fileLinks/uploadLinkStore';
import { isWaiting } from '../fileLinks/uploadLinks';
import type { WhiteboardViewport } from './boardTypes';
import type { BoardElement, Point, StrokeElement, MathElement } from './elementTypes';
import type { Guide } from './boardSnap';
import type { BBox, Frame, Handle } from './coords';
import { angleOf, boardToScreen, getElementBBox, getSelectionHandles, middleOf, turned } from './coords';
import type { WhiteboardLayer } from './boardTypes';
import { sortWhiteboardLayers, WHITEBOARD_BLEND_MODES } from './layers';
import { boardFile, fetchBoardFile } from './boardFiles';
import { strokeWidthAt } from './penLine';
import { renderMathToCanvas } from './mathRender';
import { getPictureEpoch, pictureLoaded } from './pictureEpoch';
import { paintedArea, renderRasterLayer } from './rasterLayers';
import { CODE_CARD_METRICS, CODE_FONT_STACK, TEXT_LINE_HEIGHT_FACTOR, codeFont, measureCodeCard, measureText } from './textMetrics';
import { CODE_CARD_BG, CODE_CARD_BORDER, CODE_LANGUAGE_TAG_COLOR, highlightCodeLines, tokenColor, type HighlightedLine } from './codeHighlight';
import { drawFlowElement, flowDrawKey, restingFigures } from './flowDraw';
import { placeFlowLinks } from './flowMap';
import { ensureBoardFont, getActiveFontScope, getFontEpoch, resolveFontFamily } from './fontAssets';

// ---------------------------------------------------------------------------
// Image cache (module-level, shared across renders)
// ---------------------------------------------------------------------------

const imageCache = new Map<string, HTMLImageElement>();
const imageLoadCache = new Map<string, Promise<void>>();
/** The files themselves, as they came. A backup need not fetch them again. */
const imageFiles = new Map<string, Blob>();
export const pictureFile = (address: string): Blob | undefined => imageFiles.get(address);

/** A picture that was put on a board is a file of the board: only who is signed in and may open it gets it. */
function protectedImage(src: string): ReturnType<typeof boardFile> {
	const file = boardFile(src);
	return file && /\/api\/whiteboard\/boards\/[^/]+\/files\/[^/]+$/.test(new URL(file.url).pathname) ? file : null;
}

async function loadProtectedImage(img: HTMLImageElement, src: string, file: NonNullable<ReturnType<typeof boardFile>>): Promise<void> {
	const response = await fetchBoardFile(file);
	if (!response.ok) {
		throw new Error(`Failed to load protected whiteboard image (${response.status})`);
	}
	const blob = await response.blob();
	imageFiles.set(src, blob);
	const objectUrl = URL.createObjectURL(blob);
	img.onload = () => {
		URL.revokeObjectURL(objectUrl);
	};
	img.onerror = () => {
		URL.revokeObjectURL(objectUrl);
	};
	img.src = objectUrl;
}

export function preloadImage(address: string): HTMLImageElement {
	// Anybody who can draw writes this. One picture without an address must not keep the whole board from being drawn.
	const src = typeof address === 'string' ? address : '';
	let img = imageCache.get(src);
	if (!img) {
		img = new Image();
		img.addEventListener('load', pictureLoaded);
		if (!protectedImage(src)) {
			const picture = img;
			picture.crossOrigin = 'anonymous';
			// Not in the page, so nothing else gives it a new link when one is needed.
			let tries = 0;
			picture.addEventListener('error', () => {
				if ((tries += 1) > 5) return;
				void replacementUrl(picture.src).then((next) => { if (next) picture.src = next; });
			});
			const now = shownUrl(src);
			if (isWaiting(now)) void signedUploadUrl(src).then((url) => { picture.src = url; });
			else picture.src = now;
		}
		imageCache.set(src, img);
	}
	const file = img.src || imageLoadCache.has(src) ? null : protectedImage(src);
	if (file) {
		imageLoadCache.set(
			src,
			loadProtectedImage(img, src, file)
				.catch((error) => {
					console.warn('[Whiteboard] Failed to preload protected image:', error);
				})
				.finally(() => {
					imageLoadCache.delete(src);
				})
		);
	}
	return img;
}

/** Whether this picture is here, still on its way, or not to be had. `preloadImage` asks for it. */
export function pictureState(address: string): 'here' | 'coming' | 'gone' {
	const img = imageCache.get(address);
	if (!img || !address) return 'gone';
	if (img.complete && img.naturalWidth > 0) return 'here';
	if (imageLoadCache.has(address)) return 'coming';
	if (!img.src) return protectedImage(address) ? 'gone' : 'coming';
	return img.complete ? 'gone' : 'coming';
}

// ---------------------------------------------------------------------------
// Main render
// ---------------------------------------------------------------------------

export function renderElements(
	ctx: CanvasRenderingContext2D,
	elements: BoardElement[],
	viewport: WhiteboardViewport,
	layers: WhiteboardLayer[] = [],
	figures: ReadonlyMap<string, string> = restingFigures(elements)
): void {
	elements = placeFlowLinks(elements);
	ctx.save();
	ctx.scale(viewport.zoom, viewport.zoom);
	ctx.translate(-viewport.x, -viewport.y);

	const layerOrder = new Map<string, number>();
	const layerOpacity = new Map<string, number>();
	const visibleLayers = new Map<string, WhiteboardLayer>();
	for (const layer of sortWhiteboardLayers(layers)) {
		layerOrder.set(layer.id, layer.order);
		layerOpacity.set(layer.id, layer.opacity);
		visibleLayers.set(layer.id, layer);
	}
	const sorted = [...elements].sort((a, b) => {
		const aLayer = layerOrder.get(a.layerId || '') ?? 0;
		const bLayer = layerOrder.get(b.layerId || '') ?? 0;
		if (aLayer !== bLayer) return aLayer - bLayer;
		return a.zIndex - b.zIndex;
	});
	for (const el of sorted) {
		const layer = visibleLayers.get(el.layerId || '') || null;
		if (layer && layer.visible === false) continue;
		ctx.globalAlpha = Math.max(0, Math.min(1, el.opacity * (layer ? layerOpacity.get(layer.id) ?? 1 : 1)));
		drawElement(ctx, el, figures);
	}
	ctx.globalAlpha = 1;
	ctx.restore();
}

// ---------------------------------------------------------------------------
// Layer blend compositing (canonical render path)
// ---------------------------------------------------------------------------

/** The part of a layer that is on screen, and a bit around it, drawn as large as it is shown. */
interface LayerDrawing {
	canvas: HTMLCanvasElement;
	ctx: CanvasRenderingContext2D;
	/** Pixels per board unit. */
	scale: number;
	/** Its corner on the board, in whole pixels: so all layers lie on the same grid when they are put together. */
	left: number;
	top: number;
	contentKey: string;
	// Monotonic clock for LRU eviction.
	lastUsed: number;
}

interface Box { minX: number; minY: number; maxX: number; maxY: number }

const layerCanvasCache = new Map<string, LayerDrawing>();

// What a thing draws outside its own box, in board units: heads of arrows, soft edges, names of flow parts.
const LAYER_MARGIN = 256;

/** How far beyond the screen a layer is drawn, as a part of the screen. So far one can move without drawing it anew. */
const BEYOND = 0.25;

// Cap on simultaneously cached layer bitmaps.
const MAX_CACHED_LAYER_BITMAPS = 8;

let layerCacheClock = 0;
/** Where the clock was when the board was last drawn, and the time before that. */
let drawnAt = 0;
let drawnBefore = 0;

const grown = (box: Box, x: number, y = x): Box => ({ minX: box.minX - x, minY: box.minY - y, maxX: box.maxX + x, maxY: box.maxY + y });
const shared = (a: Box, b: Box): Box => ({ minX: Math.max(a.minX, b.minX), minY: Math.max(a.minY, b.minY), maxX: Math.min(a.maxX, b.maxX), maxY: Math.min(a.maxY, b.maxY) });
const isEmpty = (box: Box): boolean => !(box.maxX > box.minX && box.maxY > box.minY);

/** Gives back what the drawings of the layers take. They are made anew when the board is drawn next. */
export function dropDrawings(): void {
	for (const { canvas } of layerCanvasCache.values()) canvas.width = canvas.height = 0;
	layerCanvasCache.clear();
}

/** Whether the drawing has all of this part of the board. Half a pixel may be missing: that is rounding. */
function covers({ canvas, scale, left, top }: LayerDrawing, part: Box): boolean {
	return part.minX * scale >= left - 0.5 && part.minY * scale >= top - 0.5
		&& part.maxX * scale <= left + canvas.width + 0.5 && part.maxY * scale <= top + canvas.height + 0.5;
}

/** This part of a layer, drawn at this scale. */
function drawLayer(layerId: string, els: BoardElement[], part: Box, scale: number, contentKey: string, figures: ReadonlyMap<string, string>): LayerDrawing {
	const canvas = layerCanvasCache.get(layerId)?.canvas ?? document.createElement('canvas');
	const left = Math.floor(part.minX * scale), top = Math.floor(part.minY * scale);
	const width = Math.max(1, Math.ceil(part.maxX * scale) - left), height = Math.max(1, Math.ceil(part.maxY * scale) - top);
	if (canvas.width !== width) canvas.width = width;
	if (canvas.height !== height) canvas.height = height;
	const ctx = canvas.getContext('2d')!;
	ctx.clearRect(0, 0, width, height);
	ctx.save();
	ctx.translate(-left, -top);
	ctx.scale(scale, scale);
	drawSortedElements(ctx, els.filter((el) => !isEmpty(shared(grown(drawnBox(el), LAYER_MARGIN), part))), figures);
	ctx.restore();
	const drawing = { canvas, ctx, scale, left, top, contentKey, lastUsed: ++layerCacheClock };
	layerCanvasCache.set(layerId, drawing);
	enforceLayerCacheCap();
	return drawing;
}

/**
 * The one that goes is no longer on screen, or it is the one drawn just before. The layers are drawn in the same order
 * every time: with the oldest gone, each of them would be missing when its turn comes, and all be drawn anew.
 */
function enforceLayerCacheCap(): void {
	if (layerCanvasCache.size <= MAX_CACHED_LAYER_BITMAPS) return;
	const entries = [...layerCanvasCache].sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
	const [id] = entries[0][1].lastUsed <= drawnBefore ? entries[0] : entries[entries.length - 2];
	layerCanvasCache.delete(id);
}

/**
 * Draw a flat, zIndex-sorted list of elements into the current context using
 * the element renderers. Each element's own opacity is applied via globalAlpha.
 * Shared by the orphan path and the drawings of the layers, so both look the same.
 */
function drawSortedElements(ctx: CanvasRenderingContext2D, els: BoardElement[], figures: ReadonlyMap<string, string>): void {
	const sorted = [...els].sort((a, b) => a.zIndex - b.zIndex);
	for (const el of sorted) {
		ctx.globalAlpha = Math.max(0, Math.min(1, el.opacity ?? 1));
		if (el.locked) drawTurned(ctx, el, () => strikeThrough(ctx, el));
		drawElement(ctx, el, figures);
	}
	ctx.globalAlpha = 1;
}

/**
 * Draw a flat list of elements (no layer filtering) into a viewport-transformed
 * context. Used for orphaned elements (those whose layerId no longer resolves),
 * drawn directly onto the already-dpr-scaled main context, so dpr = 1 here.
 */
function drawElementsToCtx(
	ctx: CanvasRenderingContext2D,
	els: BoardElement[],
	viewport: WhiteboardViewport,
	dpr: number,
	figures: ReadonlyMap<string, string>
): void {
	ctx.save();
	ctx.scale(dpr, dpr);
	ctx.scale(viewport.zoom, viewport.zoom);
	ctx.translate(-viewport.x, -viewport.y);
	drawSortedElements(ctx, els, figures);
	ctx.restore();
}

const lettersCache = new WeakMap<BoardElement, { font: string; box: Box }>();

/** `box` with the letters that stand out of it: whoever pulls at a text makes its box smaller, not the letters. */
function withLetters(el: BoardElement, box: Box): Box {
	if (el.type !== 'text' && el.type !== 'code') return box;
	const font = el.type === 'text' ? resolveFontFamily(getActiveFontScope(), el.fontId, el.fontFamily || 'sans-serif') : '', epoch = `${getFontEpoch()} ${font}`;
	const known = lettersCache.get(el);
	if (known?.font === epoch) return known.box;
	const { width, height } = el.type === 'text' ? measureText(el.text, el.fontSize || 16, font) : measureCodeCard(String(el.code || ''), el.fontSize || 13);
	const align = el.type === 'text' ? el.textAlign : 'left';
	const left = align === 'center' ? (box.minX + box.maxX - width) / 2 : align === 'right' ? box.maxX - width : box.minX;
	const all = { minX: Math.min(box.minX, left), minY: box.minY, maxX: Math.max(box.maxX, left + width), maxY: Math.max(box.maxY, box.minY + height) };
	lettersCache.set(el, { font: epoch, box: all });
	return all;
}

/** The upright box around a thing and its letters, as it is on the board. */
function uprightBox(el: BoardElement): Box {
	const own = getElementBBox(el.type === 'text' || el.type === 'code' ? { ...el, angle: 0 } : el);
	const box = withLetters(el, { minX: own.x, minY: own.y, maxX: own.x + own.width, maxY: own.y + own.height });
	const angle = el.type === 'text' || el.type === 'code' ? angleOf(el) : 0;
	if (!angle) return box;
	const middle = middleOf(own), corners = [[box.minX, box.minY], [box.maxX, box.minY], [box.minX, box.maxY], [box.maxX, box.maxY]].map(([x, y]) => turned({ x, y }, middle, angle));
	const xs = corners.map(({ x }) => x), ys = corners.map(({ y }) => y);
	return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
}

/** The part of the board a thing is drawn on, with the width of its line and its soft edge. */
function drawnBox(el: BoardElement): Box {
	const { minX, minY, maxX, maxY } = uprightBox(el), size = el.strokeWidth || 0;
	const hardness = typeof el.hardness === 'number' ? Math.max(0, Math.min(1, el.hardness)) : 1;
	// The head of an arrow is twice as wide as its line, and five wide at least.
	const pad = el.type === 'arrow' ? Math.max(5, size * 2) : size / 2 + (el.type === 'stroke' && hardness < 0.999 ? (1 - hardness) * size * 2 : 0);
	return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
}

/** The box around all of them, or null. */
function around(boxes: Iterable<Box>): Box | null {
	const all: Box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
	for (const { minX, minY, maxX, maxY } of boxes) {
		if (minX < all.minX) all.minX = minX;
		if (minY < all.minY) all.minY = minY;
		if (maxX > all.maxX) all.maxX = maxX;
		if (maxY > all.maxY) all.maxY = maxY;
	}
	return Number.isFinite(all.minX) ? all : null;
}

/** The part of the board that has something to see, or null. */
export function areaOf(elements: BoardElement[], layers: WhiteboardLayer[]): BBox | null {
	const hidden = new Set(layers.filter(({ visible }) => visible === false).map(({ id }) => id));
	const drawn = placeFlowLinks(elements).filter(({ layerId }) => !hidden.has(layerId)).map(drawnBox);
	const painted = layers.filter(({ id, mode }) => mode === 'raster' && !hidden.has(id)).map(({ id }) => paintedArea(id)).filter((area) => area !== null);
	const all = around([...drawn, ...painted.map(({ x, y, width, height }) => ({ minX: x, minY: y, maxX: x + width, maxY: y + height }))]);
	return all && { x: all.minX, y: all.minY, width: all.maxX - all.minX, height: all.maxY - all.minY };
}

/**
 * Bottom-to-top layer compositing with per-layer opacity + blend mode.
 *
 * Of each visible layer the part on screen is drawn on a canvas of its own, at the zoom it is shown with, and kept. It
 * is drawn anew when something on the layer changes, when somebody has moved past what it holds, and for another zoom.
 * So it never gets larger than a screen and a half each way, however far apart the things on it lie. Layer opacity comes
 * in when the layers are put together, so its slider draws nothing anew. The grid is no layer: draw it before.
 *
 * `moving`: the zoom is changing right now. What is there may be stretched then, as long as it reaches. Returns whether
 * everything is as sharp as it gets; if not, draw once more when the zoom rests.
 */
export function renderLayersWithBlend(
	ctx: CanvasRenderingContext2D,
	elements: BoardElement[],
	viewport: WhiteboardViewport,
	layers: WhiteboardLayer[],
	canvasW: number,
	canvasH: number,
	dpr: number,
	/** The numbers of a running flow map. Without them its parts show how they start. */
	flowFigures?: ReadonlyMap<string, string>,
	moving = false
): boolean {
	drawnBefore = drawnAt;
	drawnAt = layerCacheClock;
	const figures = flowFigures ?? restingFigures(elements);
	// Before the layers are split up: the two parts of a link can be on different ones.
	elements = placeFlowLinks(elements);
	const layerIds = new Set(layers.map((layer) => layer.id));
	const orphaned: BoardElement[] = [];
	const byLayer = new Map<string, BoardElement[]>();
	for (const el of elements) {
		const lid = el.layerId || '';
		if (!layerIds.has(lid)) {
			orphaned.push(el);
			continue;
		}
		let bucket = byLayer.get(lid);
		if (!bucket) {
			bucket = [];
			byLayer.set(lid, bucket);
		}
		bucket.push(el);
	}

	// Elements whose layerId no longer resolves to a layer render at the bottom
	// (source-over), mirroring renderElements' layer-order 0 default. Drawn onto
	// the already-dpr-scaled main context, so dpr = 1 here.
	if (orphaned.length > 0) {
		drawElementsToCtx(ctx, orphaned, viewport, 1, figures);
	}

	const { x, y, zoom } = viewport, scale = dpr * zoom;
	const screen: Box = { minX: x, minY: y, maxX: x + canvasW / zoom, maxY: y + canvasH / zoom };
	let sharp = true;

	for (const layer of sortWhiteboardLayers(layers)) {
		if (layer.visible === false) continue;
		const els = byLayer.get(layer.id);
		if (layer.mode === 'raster') {
			// Paint is drawn directly to the main context. A shape or a text on such a layer follows, over it.
			ctx.globalAlpha = Math.max(0, Math.min(1, layer.opacity ?? 1));
			ctx.globalCompositeOperation = (WHITEBOARD_BLEND_MODES.includes(layer.blendMode as (typeof WHITEBOARD_BLEND_MODES)[number])
				? layer.blendMode
				: 'source-over') as GlobalCompositeOperation;
			renderRasterLayer(ctx, layer.id, viewport);
			ctx.globalAlpha = 1;
			ctx.globalCompositeOperation = 'source-over';
		}
		// A layer without shapes allocates no offscreen bitmap.
		if (!els || els.length === 0) continue;

		const blendMode = WHITEBOARD_BLEND_MODES.includes(
			layer.blendMode as (typeof WHITEBOARD_BLEND_MODES)[number]
		)
			? layer.blendMode
			: 'source-over';

		const box = grown(around(els.map(drawnBox)) ?? screen, LAYER_MARGIN), part = shared(screen, box);
		if (isEmpty(part)) continue;

		// The font epoch folds in async custom-font loads: text elements' updatedAt
		// do not change when their font finishes loading, but their raster must. So does the
		// picture epoch for an image or a formula that arrives late.
		const contentKey = `${getFontEpoch()}:${getPictureEpoch()}|${els
			.map((el) => `${el.id}:${el.updatedAt}:${el.zIndex}:${el.opacity}:${el.locked}${flowDrawKey(el, figures)}`)
			.join('|')}`;

		let drawing = layerCanvasCache.get(layer.id);
		if (!drawing || drawing.contentKey !== contentKey || !(drawing.scale === scale || moving) || !covers(drawing, part)) {
			const wide = grown(screen, BEYOND * (screen.maxX - screen.minX), BEYOND * (screen.maxY - screen.minY));
			drawing = drawLayer(layer.id, els, shared(wide, box), scale, contentKey, figures);
		}
		drawing.lastUsed = ++layerCacheClock;

		const { canvas, left, top } = drawing;
		ctx.save();
		ctx.globalAlpha = Math.max(0, Math.min(1, layer.opacity ?? 1));
		ctx.globalCompositeOperation = blendMode as GlobalCompositeOperation;
		// The main context is already dpr-scaled by the caller.
		if (drawing.scale === scale) {
			// Pixel on pixel. Between two pixels everything would be blurred again.
			ctx.scale(1 / dpr, 1 / dpr);
			ctx.drawImage(canvas, left - Math.round(x * scale), top - Math.round(y * scale));
		} else {
			sharp = false;
			const by = zoom / drawing.scale;
			ctx.drawImage(canvas, left * by - x * zoom, top * by - y * zoom, canvas.width * by, canvas.height * by);
		}
		ctx.restore();
	}

	// Drop cached offscreens for layers that no longer exist, AND for layers whose
	// element set became empty this frame (they allocate no bitmap while empty).
	for (const id of [...layerCanvasCache.keys()]) {
		if (!layerIds.has(id)) {
			layerCanvasCache.delete(id);
			continue;
		}
		const bucket = byLayer.get(id);
		if (!bucket || bucket.length === 0) {
			layerCanvasCache.delete(id);
		}
	}
	return sharp;
}

// ---------------------------------------------------------------------------
// Element renderers
// ---------------------------------------------------------------------------

/** Everything `draw` puts on the canvas is turned as far as the thing is. */
function drawTurned(ctx: CanvasRenderingContext2D, el: BoardElement, draw: () => void): void {
	const angle = angleOf(el);
	if (!angle) return draw();
	const { x, y } = middleOf(el);
	ctx.save();
	ctx.translate(x, y);
	ctx.rotate(angle);
	ctx.translate(-x, -y);
	draw();
	ctx.restore();
}

function drawElement(ctx: CanvasRenderingContext2D, el: BoardElement, figures: ReadonlyMap<string, string>): void {
	drawTurned(ctx, el, () => {
		switch (el.type) {
			case 'stroke': renderStroke(ctx, el); break;
			case 'line': renderLine(ctx, el); break;
			case 'rect': renderRect(ctx, el); break;
			case 'ellipse': renderEllipse(ctx, el); break;
			case 'arrow': renderArrow(ctx, el); break;
			case 'text': renderText(ctx, el); break;
			case 'code': renderCode(ctx, el); break;
			case 'image': renderImage(ctx, el); break;
			case 'math': renderMath(ctx, el); break;
			case 'flow-node':
			case 'flow-link': drawFlowElement(ctx, el, figures); break;
		}
	});
}

/** Something locked has a faint cross through it. */
function strikeThrough(ctx: CanvasRenderingContext2D, { x, y, width = 0, height = 0 }: BoardElement): void {
	ctx.strokeStyle = 'rgba(255,255,255,0.45)';
	ctx.lineWidth = 1;
	ctx.setLineDash([3, 3]);
	ctx.beginPath();
	ctx.moveTo(x + 2, y + 2);
	ctx.lineTo(x + width - 2, y + height - 2);
	ctx.moveTo(x + width - 2, y + 2);
	ctx.lineTo(x + 2, y + height - 2);
	ctx.stroke();
	ctx.setLineDash([]);
}

function renderStroke(ctx: CanvasRenderingContext2D, el: StrokeElement): void {
	const pts = el.points;
	if (pts.length === 0) return;

	const size = el.strokeWidth || 1;
	const color = el.strokeColor;
	// Backward compatible: hardness defaults to 1 (existing hard-edge behavior).
	const hardness = typeof el.hardness === 'number' ? Math.max(0, Math.min(1, el.hardness)) : 1;

	ctx.lineCap = 'round';
	ctx.lineJoin = 'round';

	// Soft edge: bloom via shadowBlur when hardness < 1. A canvas does not scale that by itself.
	if (hardness < 0.999) {
		const { a, b } = ctx.getTransform();
		ctx.shadowColor = color;
		ctx.shadowBlur = (1 - hardness) * size * 2 * Math.hypot(a, b);
	}

	if (pts.length === 1) {
		const r = Math.max(0.5, strokeWidthAt(pts[0].pressure, size) / 2);
		ctx.fillStyle = color;
		ctx.beginPath();
		ctx.arc(pts[0].x, pts[0].y, r, 0, Math.PI * 2);
		ctx.fill();
		ctx.shadowBlur = 0;
		return;
	}

	// Older apps make the same difference, so everybody sees the same line.
	if (pts.some((point) => typeof point.pressure === 'number')) {
		drawVariableWidthStroke(ctx, pts, size, color);
	} else {
		ctx.strokeStyle = color;
		ctx.lineWidth = size;
		ctx.beginPath();
		ctx.moveTo(pts[0].x, pts[0].y);
		// Quadratic Bezier through midpoints for smooth curves
		for (let i = 1; i < pts.length - 1; i++) {
			const mx = (pts[i].x + pts[i + 1].x) / 2;
			const my = (pts[i].y + pts[i + 1].y) / 2;
			ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my);
		}
		ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
		ctx.stroke();
	}

	ctx.shadowBlur = 0;
}

/**
 * A stroke whose width follows the pressure, as one shape: an outline along both sides as long as it goes straight on,
 * and round at its ends and where it bends. Filled piece by piece, the edges between the pieces showed as stripes,
 * see-through ink was darker where two of them met, and a soft edge was laid over itself again and again.
 */
function drawVariableWidthStroke(ctx: CanvasRenderingContext2D, pts: Point[], size: number, color: string): void {
	type Way = { x: number; y: number };
	const radius = (point: Point) => Math.max(0.25, strokeWidthAt(point.pressure, size) / 2);
	// All of them turn the same way, so that it is still filled where two overlap.
	const round = (point: Point) => {
		const r = radius(point);
		ctx.moveTo(point.x + r, point.y);
		ctx.arc(point.x, point.y, r, 0, Math.PI * 2);
	};
	let there: number[][] = [], back: number[][] = [];
	const across = (point: Point, way: Way) => {
		const r = radius(point);
		there.push([point.x + way.y * r, point.y - way.x * r]);
		back.push([point.x - way.y * r, point.y + way.x * r]);
	};
	const outline = () => {
		[...there, ...back.reverse()].forEach(([x, y], index) => index ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
		ctx.closePath();
		[there, back] = [[], []];
	};

	ctx.fillStyle = color;
	ctx.beginPath();
	round(pts[0]);
	let a = pts[0], before: Way | null = null;
	for (const b of pts) {
		const long = Math.hypot(b.x - a.x, b.y - a.y);
		// So short that the inner side of a bend could go backwards.
		if (long < 0.05) continue;
		const way = { x: (b.x - a.x) / long, y: (b.y - a.y) / long };
		if (before && Math.hypot(way.x - before.x, way.y - before.y) * radius(a) > 0.05) {
			across(a, before);
			outline();
			round(a);
		}
		across(a, way);
		[a, before] = [b, way];
	}
	if (before) {
		across(a, before);
		outline();
		round(a);
	}
	ctx.fill();
}

function renderLine(ctx: CanvasRenderingContext2D, el: BoardElement): void {
	ctx.strokeStyle = el.strokeColor;
	ctx.lineWidth = el.strokeWidth;
	ctx.lineCap = 'round';
	const dash = (el as any).strokeDash;
	if (dash && dash.length > 0) ctx.setLineDash(dash as number[]);
	ctx.beginPath();
	ctx.moveTo(el.x, el.y);
	ctx.lineTo(el.x + el.width, el.y + el.height);
	ctx.stroke();
	ctx.setLineDash([]);
}

function renderRect(ctx: CanvasRenderingContext2D, el: BoardElement): void {
	const r = (el as any).borderRadius || 0;
	ctx.beginPath();
	if (r > 0) {
		ctx.roundRect(el.x, el.y, el.width, el.height, r);
	} else {
		ctx.rect(el.x, el.y, el.width, el.height);
	}
	if (el.fillColor && el.fillColor !== 'transparent') {
		ctx.fillStyle = el.fillColor;
		ctx.fill();
	}
	if (el.strokeWidth > 0) {
		ctx.strokeStyle = el.strokeColor;
		ctx.lineWidth = el.strokeWidth;
		const dash = (el as any).strokeDash;
		if (dash && dash.length > 0) ctx.setLineDash(dash as number[]);
		ctx.stroke();
		ctx.setLineDash([]);
	}
}

function renderEllipse(ctx: CanvasRenderingContext2D, el: BoardElement): void {
	const cx = el.x + el.width / 2;
	const cy = el.y + el.height / 2;
	const rx = Math.abs(el.width) / 2;
	const ry = Math.abs(el.height) / 2;
	ctx.beginPath();
	ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
	if (el.fillColor && el.fillColor !== 'transparent') {
		ctx.fillStyle = el.fillColor;
		ctx.fill();
	}
	if (el.strokeWidth > 0) {
		ctx.strokeStyle = el.strokeColor;
		ctx.lineWidth = el.strokeWidth;
		const dash = (el as any).strokeDash;
		if (dash && dash.length > 0) ctx.setLineDash(dash as number[]);
		ctx.stroke();
		ctx.setLineDash([]);
	}
}

function renderArrow(ctx: CanvasRenderingContext2D, el: BoardElement): void {
	const x1 = el.x, y1 = el.y;
	const x2 = el.x + el.width, y2 = el.y + el.height;
	const headLen = Math.max(10, el.strokeWidth * 4);
	const angle = Math.atan2(y2 - y1, x2 - x1);

	ctx.strokeStyle = el.strokeColor;
	ctx.lineWidth = el.strokeWidth;
	ctx.lineCap = 'round';
	ctx.lineJoin = 'round';
	const dash = (el as any).strokeDash;
	if (dash && dash.length > 0) ctx.setLineDash(dash as number[]);
	ctx.beginPath();
	ctx.moveTo(x1, y1);
	ctx.lineTo(x2, y2);
	ctx.stroke();
	ctx.setLineDash([]);

	const arrowHead = (el as any).arrowHead || 'end';
	if (arrowHead === 'end' || arrowHead === 'both') {
		drawArrowHead(ctx, x2, y2, angle, headLen, el.strokeColor);
	}
	if (arrowHead === 'both') {
		drawArrowHead(ctx, x1, y1, angle + Math.PI, headLen, el.strokeColor);
	}
}

function drawArrowHead(ctx: CanvasRenderingContext2D, x: number, y: number, angle: number, len: number, color: string): void {
	ctx.fillStyle = color;
	ctx.beginPath();
	ctx.moveTo(x, y);
	ctx.lineTo(x - len * Math.cos(angle - Math.PI / 6), y - len * Math.sin(angle - Math.PI / 6));
	ctx.lineTo(x - len * Math.cos(angle + Math.PI / 6), y - len * Math.sin(angle + Math.PI / 6));
	ctx.closePath();
	ctx.fill();
}

function renderText(ctx: CanvasRenderingContext2D, el: BoardElement): void {
	const te = el as any;
	const fontSize = te.fontSize || 16;
	const fallbackFamily = te.fontFamily || 'sans-serif';
	const fontFamily = resolveFontFamily(getActiveFontScope(), te.fontId, fallbackFamily);
	if (te.fontId) ensureBoardFont(getActiveFontScope(), te.fontId);
	ctx.font = `${fontSize}px ${fontFamily}`;
	ctx.fillStyle = el.strokeColor;
	ctx.textAlign = te.textAlign || 'left';
	ctx.textBaseline = 'top';

	const text: string = te.text || '';
	const lines = text.split('\n');
	const lineHeight = fontSize * TEXT_LINE_HEIGHT_FACTOR;
	for (let i = 0; i < lines.length; i++) {
		let tx = el.x;
		if (te.textAlign === 'center') tx = el.x + el.width / 2;
		else if (te.textAlign === 'right') tx = el.x + el.width;
		ctx.fillText(lines[i], tx, el.y + i * lineHeight);
	}
}

// Measured code layout — run x-offsets depend on the live monospace font, so
// they are cached per element identity + size, not with the prism token cache
// (which is font-independent). Keeps the render loop free of per-frame
// measureText storms on large pastes.
interface CodeLayout {
	lines: HighlightedLine[];
	advances: number[][];
}

const codeLayoutCache = new Map<string, CodeLayout>();
const CODE_LAYOUT_CACHE_MAX = 60;

function layoutCode(el: BoardElement, fontSize: number): CodeLayout {
	const ce = el as any;
	const key = `${el.id}:${ce.updatedAt}:${Math.round(fontSize)}:${ce.code.length}`;
	const hit = codeLayoutCache.get(key);
	if (hit) {
		codeLayoutCache.delete(key);
		codeLayoutCache.set(key, hit);
		return hit;
	}
	const lines = highlightCodeLines(String(ce.code || ''), String(ce.language || ''));
	const advances = lines.map((line) => {
		const offsets: number[] = [];
		let x = 0;
		for (const run of line) {
			offsets.push(x);
			x += ctx0Measure(run.text, codeFont(fontSize));
		}
		return offsets;
	});
	const layout: CodeLayout = { lines, advances };
	codeLayoutCache.set(key, layout);
	while (codeLayoutCache.size > CODE_LAYOUT_CACHE_MAX) {
		const oldest = codeLayoutCache.keys().next().value;
		if (oldest === undefined) break;
		codeLayoutCache.delete(oldest);
	}
	return layout;
}

let measureCtx: CanvasRenderingContext2D | null | undefined;

function ctx0Measure(text: string, font: string): number {
	if (measureCtx === undefined) {
		measureCtx = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
	}
	if (!measureCtx) return text.length * fontSizeFromFont(font) * 0.6;
	measureCtx.font = font;
	return measureCtx.measureText(text).width;
}

function fontSizeFromFont(font: string): number {
	const match = /(\d+(?:\.\d+)?)px/.exec(font);
	return match ? Number(match[1]) : 16;
}

function renderCode(ctx: CanvasRenderingContext2D, el: BoardElement): void {
	const ce = el as any;
	const fontSize = ce.fontSize || 13;
	const pad = CODE_CARD_METRICS.padding;

	// Card
	ctx.beginPath();
	ctx.roundRect(el.x, el.y, el.width, el.height, CODE_CARD_METRICS.borderRadius);
	ctx.fillStyle = CODE_CARD_BG;
	ctx.fill();
	if (el.strokeWidth > 0) {
		ctx.strokeStyle = CODE_CARD_BORDER;
		ctx.lineWidth = el.strokeWidth;
		ctx.stroke();
	}

	// Language tag, top-right inside the card
	const tagSize = Math.max(9, Math.round(fontSize * 0.62));
	if (ce.language) {
		ctx.font = `${tagSize}px ${CODE_FONT_STACK}`;
		ctx.fillStyle = CODE_LANGUAGE_TAG_COLOR;
		ctx.textAlign = 'right';
		ctx.textBaseline = 'top';
		ctx.fillText(String(ce.language), el.x + el.width - pad, el.y + Math.round(pad * 0.35));
	}

	// Tokenized lines
	const layout = layoutCode(el, fontSize);
	ctx.font = codeFont(fontSize);
	ctx.textAlign = 'left';
	ctx.textBaseline = 'top';
	const lineHeight = fontSize * TEXT_LINE_HEIGHT_FACTOR;
	for (let i = 0; i < layout.lines.length; i++) {
		const line = layout.lines[i];
		const offsets = layout.advances[i];
		const y = el.y + pad + i * lineHeight;
		for (let r = 0; r < line.length; r++) {
			const run = line[r];
			ctx.fillStyle = tokenColor(run.type);
			ctx.fillText(run.text, el.x + pad + offsets[r], y);
		}
	}
}

function drawImagePlaceholder(ctx: CanvasRenderingContext2D, el: BoardElement): void {
	ctx.strokeStyle = el.strokeColor;
	ctx.lineWidth = 1;
	ctx.setLineDash([4, 4]);
	ctx.strokeRect(el.x, el.y, el.width, el.height);
	ctx.setLineDash([]);
}

function renderImage(ctx: CanvasRenderingContext2D, el: BoardElement): void {
	const ie = el as any;
	const img = preloadImage(ie.src);
	try {
		if (img.complete && img.naturalWidth > 0) {
			ctx.drawImage(img, el.x, el.y, el.width, el.height);
		} else {
			// Placeholder while loading (or when the load never completes).
			drawImagePlaceholder(ctx, el);
		}
	} catch (error) {
		// drawImage can throw on a tainted/failed cross-origin load; never let a
		// single broken image take down the whole render loop.
		drawImagePlaceholder(ctx, el);
	}
}

function renderMath(ctx: CanvasRenderingContext2D, el: BoardElement): void {
	const me = el as MathElement;
	// renderElements / drawElementsToCtx already fold the element opacity into
	// globalAlpha. Divide it back out so renderMathToCanvas can multiply the
	// element opacity in (per its signature) without double-applying.
	const layerAlpha = me.opacity > 0 ? ctx.globalAlpha / me.opacity : 1;
	ctx.globalAlpha = Number.isFinite(layerAlpha) ? layerAlpha : 1;
	renderMathToCanvas(ctx, me.latex, me.x, me.y, me.fontSize, me.strokeColor, me.opacity);
}

// ---------------------------------------------------------------------------
// Grid
// ---------------------------------------------------------------------------

export function renderGrid(ctx: CanvasRenderingContext2D, viewport: WhiteboardViewport, w: number, h: number, gridSize: number): void {
	const effectiveGrid = gridSize * viewport.zoom;
	if (effectiveGrid < 6) return;

	const startX = -(viewport.x * viewport.zoom) % effectiveGrid;
	const startY = -(viewport.y * viewport.zoom) % effectiveGrid;
	const majorEvery = effectiveGrid * 5;
	const majorOffsetX = -(viewport.x * viewport.zoom) % majorEvery;
	const majorOffsetY = -(viewport.y * viewport.zoom) % majorEvery;

	ctx.save();
	ctx.lineWidth = 1;
	// Two Path2D batches (minor + major) instead of hundreds of individual
	// beginPath/stroke calls — same geometry, two strokes total.
	const minor = new Path2D();
	for (let x = startX; x < w; x += effectiveGrid) {
		minor.moveTo(Math.round(x) + 0.5, 0);
		minor.lineTo(Math.round(x) + 0.5, h);
	}
	for (let y = startY; y < h; y += effectiveGrid) {
		minor.moveTo(0, Math.round(y) + 0.5);
		minor.lineTo(w, Math.round(y) + 0.5);
	}
	ctx.strokeStyle = 'rgba(30, 41, 59, 0.10)';
	ctx.stroke(minor);

	const major = new Path2D();
	for (let x = majorOffsetX; x < w; x += majorEvery) {
		major.moveTo(Math.round(x) + 0.5, 0);
		major.lineTo(Math.round(x) + 0.5, h);
	}
	for (let y = majorOffsetY; y < h; y += majorEvery) {
		major.moveTo(0, Math.round(y) + 0.5);
		major.lineTo(w, Math.round(y) + 0.5);
	}
	ctx.strokeStyle = 'rgba(30, 41, 59, 0.22)';
	ctx.stroke(major);

	if (effectiveGrid >= 10) {
		ctx.fillStyle = 'rgba(15, 23, 42, 0.55)';
		ctx.font = '10px ui-sans-serif, system-ui, sans-serif';
		ctx.textBaseline = 'top';
		for (let x = majorOffsetX; x < w; x += majorEvery) {
			const boardX = Math.round(viewport.x + x / viewport.zoom);
			ctx.fillText(String(boardX), Math.round(x) + 4, 4);
		}
		ctx.textBaseline = 'bottom';
		for (let y = majorOffsetY; y < h; y += majorEvery) {
			const boardY = Math.round(viewport.y + y / viewport.zoom);
			ctx.fillText(String(boardY), 4, Math.round(y) - 2);
		}
	}
	ctx.restore();
}

// ---------------------------------------------------------------------------
// Selection overlays
// ---------------------------------------------------------------------------

export function renderSelectionBox(ctx: CanvasRenderingContext2D, frame: Frame, viewport: WhiteboardViewport): void {
	const corners = getSelectionHandles(frame, viewport).filter(({ position }) => position.length === 2);
	ctx.strokeStyle = '#6366f1';
	ctx.lineWidth = 1.5;
	ctx.setLineDash([6, 3]);
	ctx.beginPath();
	for (const { x, y } of corners) ctx.lineTo(x, y);
	ctx.closePath();
	ctx.stroke();
	ctx.setLineDash([]);
}

export function renderHandles(ctx: CanvasRenderingContext2D, handles: Handle[]): void {
	const size = 12;
	const [top, turn] = ['n', 'rotate'].map((position) => handles.find((h) => h.position === position));
	if (top && turn) {
		ctx.strokeStyle = '#6366f1';
		ctx.lineWidth = 1;
		ctx.beginPath();
		ctx.moveTo(top.x, top.y);
		ctx.lineTo(turn.x, turn.y);
		ctx.stroke();
	}
	for (const h of handles) {
		if (h.position === 'rotate') {
			ctx.fillStyle = '#ffffff';
			ctx.strokeStyle = '#6366f1';
			ctx.lineWidth = 1.5;
			ctx.beginPath();
			ctx.arc(h.x, h.y, size / 2 + 2, 0, Math.PI * 2);
			ctx.fill();
			ctx.stroke();
		} else {
			ctx.fillStyle = '#ffffff';
			ctx.strokeStyle = '#6366f1';
			ctx.lineWidth = 1.5;
			ctx.fillRect(h.x - size / 2, h.y - size / 2, size, size);
			ctx.strokeRect(h.x - size / 2, h.y - size / 2, size, size);
		}
	}
}

export function renderDrawPreview(
	ctx: CanvasRenderingContext2D,
	previewEl: BoardElement,
	viewport: WhiteboardViewport
): void {
	ctx.save();
	ctx.scale(viewport.zoom, viewport.zoom);
	ctx.translate(-viewport.x, -viewport.y);
	ctx.globalAlpha = previewEl.opacity;
	drawElement(ctx, previewEl, restingFigures([previewEl]));

	ctx.restore();
}

export function renderSelectionRect(ctx: CanvasRenderingContext2D, rect: BBox, viewport: WhiteboardViewport): void {
	const tl = boardToScreen(rect.x, rect.y, viewport);
	const br = boardToScreen(rect.x + rect.width, rect.y + rect.height, viewport);
	ctx.fillStyle = 'rgba(99, 102, 241, 0.08)';
	ctx.strokeStyle = 'rgba(99, 102, 241, 0.5)';
	ctx.lineWidth = 1;
	ctx.fillRect(tl.x, tl.y, br.x - tl.x, br.y - tl.y);
	ctx.strokeRect(tl.x, tl.y, br.x - tl.x, br.y - tl.y);
}

/** Thin lines through everything that is in line with what is dragged. */
export function renderGuides(ctx: CanvasRenderingContext2D, guides: Guide[], vp: WhiteboardViewport): void {
	ctx.strokeStyle = '#db2777';
	ctx.lineWidth = 1;
	ctx.beginPath();
	for (const { axis, at, from, to } of guides) {
		const start = axis === 'x' ? boardToScreen(at, from, vp) : boardToScreen(from, at, vp), end = axis === 'x' ? boardToScreen(at, to, vp) : boardToScreen(to, at, vp);
		// In the middle of a pixel, so that it is one pixel wide.
		const aside = axis === 'x' ? [Math.round(start.x) + 0.5, 0] : [0, Math.round(start.y) + 0.5];
		ctx.moveTo(aside[0] || start.x, aside[1] || start.y);
		ctx.lineTo(aside[0] || end.x, aside[1] || end.y);
	}
	ctx.stroke();
}

// ---------------------------------------------------------------------------
// Remote cursors
// ---------------------------------------------------------------------------

interface RemoteCursor {
	userId: string;
	username: string;
	color: string;
	x: number;
	y: number;
}

export function renderRemoteCursors(ctx: CanvasRenderingContext2D, cursors: RemoteCursor[], viewport: WhiteboardViewport): void {
	for (const c of cursors) {
		const screen = boardToScreen(c.x, c.y, viewport);
		const color = c.color || '#6366f1';

		ctx.fillStyle = color;
		ctx.beginPath();
		ctx.arc(screen.x, screen.y, 5, 0, Math.PI * 2);
		ctx.fill();
		ctx.strokeStyle = 'rgba(255,255,255,0.85)';
		ctx.lineWidth = 1.5;
		ctx.stroke();

		ctx.font = '11px sans-serif';
		const tw = ctx.measureText(c.username).width;
		const lx = screen.x + 8;
		const ly = screen.y - 6;
		ctx.fillStyle = color;
		ctx.globalAlpha = 0.88;
		const pad = 3;
		ctx.beginPath();
		ctx.roundRect(lx - pad, ly - 11 - pad, tw + pad * 2, 14 + pad, 4);
		ctx.fill();
		ctx.globalAlpha = 1;
		ctx.fillStyle = '#ffffff';
		ctx.fillText(c.username, lx, ly);
	}
}
