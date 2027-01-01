import { get, writable } from 'svelte/store';
import { boardStore } from './boardStore';
import type { WhiteboardLayer } from './boardTypes';
import type { PaintedStep, Way } from './boardUndo';
import { boardFile, fetchBoardFile } from './boardFiles';
import { holdsAfter, MAKER, picturesIn, saysWhatItHolds } from './layers';
import { uploadWhiteboardImage } from './imageImports';

// Bitmap ceiling for a raster (Paint) layer, in device px.
// Dropped from 4096 to 2048: 4x less RAM per layer (2048*2048*4 = 16MB vs
// 4096*4096*4 = 64MB), still sharp for brush work at typical zooms. Painting
// clamps to these bounds (see paintRasterDab), so any dab whose center falls
// outside [0, RASTER_WIDTH] x [0, RASTER_HEIGHT] is skipped before drawImage.
const RASTER_WIDTH = 2048;
const RASTER_HEIGHT = 2048;
const stampCache = new Map<string, HTMLCanvasElement>();

interface Rect {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
}
const WHOLE: Rect = { minX: 0, minY: 0, maxX: RASTER_WIDTH, maxY: RASTER_HEIGHT };

/** What a layer holds in one area. Without an area it is empty. */
interface Part {
	canvas: HTMLCanvasElement;
	rect: Rect | null;
}

type Dab = (ctx: CanvasRenderingContext2D) => void;

/** One stroke of this person. Taking one back is a stroke as well. */
interface Stroke {
	layerId: string;
	rect: Rect | null;
	/** To paint it once more, on the picture somebody else made meanwhile. */
	dabs: Dab[];
	/** While it is being painted: the layer without it. */
	under?: Part;
	/** Its area without it and with it, as long as it can be taken back. */
	before?: ImageData;
	after?: ImageData;
	/** Of a step: the stroke that it takes back or does again. It needs the colours of that when it is painted once more. */
	of?: Stroke;
	/** Several that became one: the colour of every point in the area, or `AS_IT_IS`. */
	colours?: Uint32Array;
	/** The pictures made here of which it is the last stroke. Those before it are in them as well. */
	pictures: string[];
}

/**
 * A paint layer as it is here. The others get it as one picture of everything on it, so a picture is
 * made only on top of the stored one: `assetUrl` says which that is.
 */
interface PaintLayer {
	boardId: string;
	layerId: string;
	bitmap: HTMLCanvasElement;
	/** The area of the stored picture together with every stroke since. */
	used: Rect | null;
	assetUrl?: string;
	/**
	 * This person's strokes that are not in the saved board. Until then a picture can come that lacks
	 * them, and they are painted on it. A picture holds all of them up to one of them.
	 */
	strokes: Stroke[];
	/** How many of these came with a picture of somebody else. */
	brought: number;
	/** The layer without the other ones. Null when there are none. */
	without: Part | null;
	/** They could not be stored, or not be put on the stored picture because that did not load. */
	failed?: boolean;
}

const paintLayers = new Map<string, PaintLayer>();
/** A backup brings a layer to another board, and it keeps its id there. */
const nameOf = (boardId: string, layerId: string): string => `${boardId}\n${layerId}`;
const paintOf = (layerId: string, boardId = get(boardStore).boardId): PaintLayer | undefined => paintLayers.get(nameOf(boardId, layerId));
boardStore.whilePainting(() => get(boardStore).layers.some(({ id }) => openStroke(id)));

function paintLayer(boardId: string, layerId: string): PaintLayer {
	let paint = paintOf(layerId, boardId);
	if (paint) return paint;
	const bitmap = document.createElement('canvas');
	bitmap.width = RASTER_WIDTH;
	bitmap.height = RASTER_HEIGHT;
	bitmap.dataset.whiteboardRasterLayer = layerId;
	paint = { boardId, layerId, bitmap, used: null, strokes: [], brought: 0, without: null };
	paintLayers.set(nameOf(boardId, layerId), paint);
	return paint;
}

/** How many of this person's strokes are in the picture of this layer. */
function strokesIn(paint: PaintLayer, layer: WhiteboardLayer | undefined): number {
	const pictures = picturesIn(layer);
	return paint.strokes.findLastIndex((stroke) => stroke.pictures.some((one) => pictures.includes(one))) + 1;
}
/** Something is painted that the picture of the layer lacks. */
const waits = (paint: PaintLayer): boolean => strokesIn(paint, boardStore.getLayer(paint.boardId, paint.layerId)) < paint.strokes.length;
const openStroke = (layerId: string, boardId?: string): Stroke | undefined => paintOf(layerId, boardId)?.strokes.find(({ under }) => under);

function grown(rect: Rect | null, more: Rect | null): Rect | null {
	if (!more) return rect;
	const both = rect ?? more;
	return {
		minX: Math.max(0, Math.floor(Math.min(both.minX, more.minX))),
		minY: Math.max(0, Math.floor(Math.min(both.minY, more.minY))),
		maxX: Math.min(RASTER_WIDTH, Math.ceil(Math.max(both.maxX, more.maxX))),
		maxY: Math.min(RASTER_HEIGHT, Math.ceil(Math.max(both.maxY, more.maxY)))
	};
}

function draw(ctx: CanvasRenderingContext2D, part: Part, origin: Rect = WHOLE): void {
	if (part.rect) ctx.drawImage(part.canvas, part.rect.minX - origin.minX, part.rect.minY - origin.minY);
}

function cut(from: Part, rect: Rect | null): Part {
	const canvas = document.createElement('canvas');
	canvas.width = rect ? rect.maxX - rect.minX : 1;
	canvas.height = rect ? rect.maxY - rect.minY : 1;
	if (rect) draw(canvas.getContext('2d')!, from, rect);
	return { canvas, rect };
}

/** With these strokes on it. */
function painted(part: Part, strokes: Stroke[]): Part {
	const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d')!;
	canvas.width = RASTER_WIDTH;
	canvas.height = RASTER_HEIGHT;
	draw(ctx, part);
	for (const { dabs } of strokes) for (const dab of dabs) dab(ctx);
	return cut({ canvas, rect: WHOLE }, strokes.reduce((rect, stroke) => grown(rect, stroke.rect), part.rect));
}

const wholeOf = ({ bitmap }: PaintLayer): Part => ({ canvas: bitmap, rect: WHOLE });
const copyOf = (paint: PaintLayer): Part => cut(wholeOf(paint), paint.used);

function pixels(from: Part, rect: Rect): ImageData {
	const { canvas } = cut(from, rect);
	return canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
}

// ---------------------------------------------------------------------------
// Strokes, and taking them back
//
// Each is one of the steps of the board (boardUndo.ts). It keeps the pixels in the
// stroke's area before it and after it.
// ---------------------------------------------------------------------------

/** So much is kept of the strokes of one layer that are not saved: their pixels, and some 50,000 dabs. */
const MAX_STROKE_BYTES = 32 * 1024 * 1024 + 10_000_000;
const DAB_BYTES = 200;
const pixelBytes = ({ before }: Stroke): number => 2 * (before?.data.byteLength ?? 0);

interface PaintStep extends PaintedStep {
	stroke: Stroke;
}

/** Call before the stroke's first dab. */
export function beginRasterStroke(layerId: string): void {
	endStroke(layerId);
	const paint = paintLayer(get(boardStore).boardId, layerId);
	const under = copyOf(paint);
	paint.without ??= under;
	paint.strokes.push({ layerId, rect: null, dabs: [], under, pictures: [] });
}

function endStroke(layerId: string, boardId?: string): void {
	const stroke = openStroke(layerId, boardId), paint = paintOf(layerId, boardId);
	if (!stroke || !paint) return;
	const under = stroke.under!, rect = stroke.rect;
	stroke.under = undefined;
	if (!rect) {
		// Nothing was painted, for example on a locked layer.
		paint.strokes = paint.strokes.filter((one) => one !== stroke);
		if (paint.strokes.length === paint.brought) paint.without = null;
		return;
	}
	stroke.before = pixels(under, rect);
	stroke.after = pixels(wholeOf(paint), rect);
	const unsaved = paint.strokes.slice(paint.brought).reduce((sum, one) => sum + pixelBytes(one) + one.dabs.length * DAB_BYTES, 0);
	if (unsaved > MAX_STROKE_BYTES) joinStrokes(layerId, paint);
	const step: PaintStep = { layerId, bytes: pixelBytes(stroke), run: (way) => takeBack(stroke, way, paint.boardId), stroke };
	const steps = boardStore.addPaintStep(paint.boardId, step);
	// The pixels go when the stroke can no longer be taken back, unless one that is not saved takes it back.
	const strokes = [...paintLayers.values()].filter(({ boardId }) => boardId === paint.boardId).flatMap((one) => one.strokes);
	const needed = new Set([...steps.map((one) => (one as Partial<PaintStep>).stroke), ...strokes.map((one) => one.of)]);
	for (const one of strokes) if (!one.under && !needed.has(one)) one.before = one.after = undefined;
}

/** Nothing to see, and yet a colour: no point of a canvas is that. */
const AS_IT_IS = 1;

/**
 * Too much is kept: the strokes become one, which gives every point they changed the colour it has now.
 * Also a point that one of them changed and another one changed back: a picture can hold only the first.
 */
function joinStrokes(layerId: string, paint: PaintLayer): void {
	const strokes = paint.strokes.splice(paint.brought), rect = strokes.reduce<Rect | null>((all, one) => grown(all, one.rect), null)!;
	const { canvas } = cut(paint.without!, WHOLE), width = rect.maxX - rect.minX;
	const points = (from: HTMLCanvasElement, area: Rect) => new Uint32Array(pixels({ canvas: from, rect: WHOLE }, area).data.buffer);
	const colours = new Uint32Array(width * (rect.maxY - rect.minY)).fill(AS_IT_IS);
	for (const { rect: area, dabs, colours: joined } of strokes) {
		if (!area) continue;
		const was = points(canvas, area), at = (area.minY - rect.minY) * width + area.minX - rect.minX, across = area.maxX - area.minX;
		for (const dab of dabs) dab(canvas.getContext('2d')!);
		points(canvas, area).forEach((colour, i) => {
			if (colour !== was[i] || (joined && joined[i] !== AS_IT_IS)) colours[at + Math.floor(i / across) * width + i % across] = colour;
		});
	}
	const dab: Dab = (ctx) => {
		const now = pixels({ canvas: ctx.canvas, rect: WHOLE }, rect), is = new Uint32Array(now.data.buffer);
		for (let i = 0; i < is.length; i += 1) if (colours[i] !== AS_IT_IS) is[i] = colours[i];
		ctx.putImageData(now, rect.minX, rect.minY);
	};
	paint.strokes.push({ layerId, rect, dabs: [dab], colours, pictures: strokes.at(-1)!.pictures });
}

/** Where the layer looks as in `from`, it looks as in `to` afterwards. What was painted over it since stays. */
function exchange(ctx: CanvasRenderingContext2D, rect: Rect, from: ImageData | undefined, to: ImageData | undefined): void {
	if (!from || !to) return;
	const now = pixels({ canvas: ctx.canvas, rect: WHOLE }, rect);
	const [is, was, then] = [now, from, to].map(({ data }) => new Uint32Array(data.buffer));
	for (let i = 0; i < is.length; i += 1) if (is[i] === was[i]) is[i] = then[i];
	ctx.putImageData(now, rect.minX, rect.minY);
}

/** A stroke goes, or comes back. The locks of a layer are for painting, not for this. */
function takeBack(stroke: Stroke, way: Way, boardId: string): boolean {
	const { layerId } = stroke, rect = stroke.rect!, paint = paintOf(layerId, boardId);
	if (!paint || openStroke(layerId, boardId)) return false;
	const dab: Dab = (ctx) => way === 'undo' ? exchange(ctx, rect, stroke.after, stroke.before) : exchange(ctx, rect, stroke.before, stroke.after);
	paint.without ??= copyOf(paint);
	dab(paint.bitmap.getContext('2d')!);
	paint.used = grown(paint.used, rect);
	paint.strokes.push({ layerId, rect, dabs: [dab], of: stroke, pictures: [] });
	boardStore.repaint();
	void store(boardId, layerId);
	return true;
}

/**
 * The area of the stroke being painted (board space), or null. The renderer uses this
 * to clip recomposites to just the region the in-flight stroke touched.
 */
/** Where something is painted on this layer. An older app says the whole layer when it does not know. */
export function paintedArea(layerId: string): { x: number; y: number; width: number; height: number } | null {
	const rect = paintOf(layerId)?.used;
	return rect ? { x: rect.minX, y: rect.minY, width: rect.maxX - rect.minX, height: rect.maxY - rect.minY } : null;
}

export function getRasterStrokeDirtyBounds(layerId: string): Rect | null {
	return openStroke(layerId)?.rect ?? null;
}

function parseColor(color: string): string {
	return color && color !== 'transparent' ? color : '#111827';
}

function getStamp(size: number, hardness: number, color: string): HTMLCanvasElement {
	const diameter = Math.max(2, Math.ceil(size));
	const key = `${diameter}:${Math.round(hardness * 100)}:${color}`;
	const cached = stampCache.get(key);
	if (cached) return cached;

	const stamp = document.createElement('canvas');
	stamp.width = diameter;
	stamp.height = diameter;
	const ctx = stamp.getContext('2d')!;
	const radius = diameter / 2;
	const edge = Math.max(0, Math.min(1, hardness));
	// First how much there is of the colour, then the colour: on its way to `transparent` it would turn black.
	const gradient = ctx.createRadialGradient(radius, radius, 0, radius, radius, radius);
	gradient.addColorStop(0, '#000000');
	gradient.addColorStop(Math.max(0.01, edge), '#000000');
	gradient.addColorStop(1, 'transparent');
	ctx.fillStyle = gradient;
	ctx.fillRect(0, 0, diameter, diameter);
	ctx.globalCompositeOperation = 'source-in';
	ctx.fillStyle = parseColor(color);
	ctx.fillRect(0, 0, diameter, diameter);
	stampCache.set(key, stamp);
	return stamp;
}

export function paintRasterDab(
	layerId: string,
	x: number,
	y: number,
	size: number,
	color: string,
	opacity: number,
	hardness: number,
	pressure = 1,
	eraser = false
): void {
	const layer = get(boardStore).layers.find((candidate) => candidate.id === layerId);
	if (!layer || layer.locked || layer.lockPixels || (layer.lockAlpha && eraser)) return;
	const effectiveSize = Math.max(1, size * (0.4 + 0.6 * Math.max(0, Math.min(1, pressure))));
	// Cheap guard: skip dabs whose center falls outside the bitmap bounds.
	if (x < 0 || y < 0 || x > RASTER_WIDTH || y > RASTER_HEIGHT) return;
	if (!openStroke(layerId)) beginRasterStroke(layerId);
	const paint = paintOf(layerId)!, stroke = openStroke(layerId)!;
	const stamp = getStamp(effectiveSize, hardness, color);
	const { lockAlpha } = layer;
	const dab: Dab = (ctx) => {
		ctx.save();
		ctx.globalCompositeOperation = lockAlpha ? 'source-atop' : eraser ? 'destination-out' : 'source-over';
		ctx.globalAlpha = Math.max(0, Math.min(1, opacity));
		ctx.drawImage(stamp, x - stamp.width / 2, y - stamp.height / 2);
		ctx.restore();
	};
	dab(paint.bitmap.getContext('2d')!);
	stroke.dabs.push(dab);
	const reach = stamp.width / 2 + 1;
	const touched = { minX: x - reach, minY: y - reach, maxX: x + reach, maxY: y + reach };
	stroke.rect = grown(stroke.rect, touched);
	paint.used = grown(paint.used, touched);
}

export function paintRasterSegment(
	layerId: string,
	fromX: number,
	fromY: number,
	toX: number,
	toY: number,
	size: number,
	color: string,
	opacity: number,
	hardness: number,
	pressure = 1,
	eraser = false
): void {
	const distance = Math.hypot(toX - fromX, toY - fromY);
	const spacing = Math.max(1, size * 0.18);
	const steps = Math.max(1, Math.ceil(distance / spacing));
	for (let i = 1; i <= steps; i += 1) {
		const t = i / steps;
		paintRasterDab(layerId, fromX + (toX - fromX) * t, fromY + (toY - fromY) * t, size, color, opacity, hardness, pressure, eraser);
	}
}

export function renderRasterLayer(
	ctx: CanvasRenderingContext2D,
	layerId: string,
	viewport: { x: number; y: number; zoom: number }
): boolean {
	const bitmap = paintOf(layerId)?.bitmap;
	if (!bitmap) return false;
	ctx.save();
	ctx.scale(viewport.zoom, viewport.zoom);
	ctx.translate(-viewport.x, -viewport.y);
	ctx.drawImage(bitmap, 0, 0);
	ctx.restore();
	return true;
}

// ---------------------------------------------------------------------------
// The stored picture
// ---------------------------------------------------------------------------

const loading = new Map<string, { url: string; done: Promise<void> }>();

async function loadPicture(assetUrl: string): Promise<HTMLImageElement> {
	const file = boardFile(assetUrl);
	if (!file) throw new Error('The picture of this layer is not a file of this server');
	const response = await fetchBoardFile(file);
	if (!response.ok) throw new Error(`Raster layer asset load failed (${response.status})`);
	const objectUrl = URL.createObjectURL(await response.blob());
	try {
		const image = new Image();
		image.src = objectUrl;
		await new Promise<void>((resolve, reject) => {
			image.onload = () => resolve();
			image.onerror = () => reject(new Error('Raster layer image decode failed'));
		});
		return image;
	} finally {
		URL.revokeObjectURL(objectUrl);
	}
}

/** The stored picture of a paint layer comes on screen, unless it is there already. */
export function hydrateRasterLayer(boardId: string, layer: WhiteboardLayer): Promise<void> {
	const { id, assetUrl: url } = layer, name = nameOf(boardId, id);
	const here = paintOf(id, boardId);
	if (here?.assetUrl === url) {
		// The layer was gone when this person's strokes were to be stored.
		if (here && !here.failed && waits(here)) void store(boardId, id);
		return Promise.resolve();
	}
	const show = (picture: HTMLImageElement | null) => {
		// Another one can have come meanwhile.
		const now = boardStore.getLayer(boardId, id);
		if (!now || now.assetUrl !== url) return;
		const paint = paintLayer(boardId, id);
		place(paint, now, picture);
		boardStore.repaint();
		if (waits(paint)) void store(boardId, id);
	};
	if (!url) {
		show(null);
		return Promise.resolve();
	}
	const under = loading.get(name);
	if (under?.url === url) return under.done;
	const done = loadPicture(url).then(show).catch((error) => {
		const paint = paintOf(id, boardId);
		if (paint && waits(paint)) tell(paint, true);
		throw error;
	}).finally(() => {
		if (loading.get(name)?.url === url) loading.delete(name);
	});
	loading.set(name, { url, done });
	return done;
}

/** The layer as it is stored, and on top of it this person's strokes that the stored picture does not hold. */
function place(paint: PaintLayer, layer: WhiteboardLayer, picture: HTMLImageElement | null): void {
	const { assetOffsetX, assetOffsetY, pixelWidth = RASTER_WIDTH, pixelHeight = RASTER_HEIGHT } = layer;
	// An older app stores only the area of its last stroke, and leaves `holds` out or as it was.
	const complete = !picture || saysWhatItHolds(layer);
	const without = paint.without ?? copyOf(paint);
	if (complete) paint.brought = strokesIn(paint, layer);
	const missing = paint.strokes.slice(paint.brought);
	const ctx = paint.bitmap.getContext('2d')!;
	ctx.clearRect(0, 0, RASTER_WIDTH, RASTER_HEIGHT);
	paint.used = null;
	if (!complete) {
		draw(ctx, without);
		paint.used = without.rect;
	}
	if (picture) {
		const area = typeof assetOffsetX === 'number' && typeof assetOffsetY === 'number' && (pixelWidth < RASTER_WIDTH || pixelHeight < RASTER_HEIGHT)
			? { minX: assetOffsetX, minY: assetOffsetY, maxX: assetOffsetX + picture.width, maxY: assetOffsetY + picture.height }
			: WHOLE;
		const [x, y, width, height] = [area.minX, area.minY, area.maxX - area.minX, area.maxY - area.minY];
		ctx.clearRect(x, y, width, height);
		ctx.drawImage(picture, x, y, width, height);
		paint.used = grown(paint.used, area);
	}
	paint.assetUrl = layer.assetUrl;
	paint.without = missing.length ? copyOf(paint) : null;
	for (const stroke of missing) {
		if (stroke.under) stroke.under = copyOf(paint);
		if (stroke.before) stroke.before = pixels(wholeOf(paint), stroke.rect!);
		for (const dab of stroke.dabs) dab(ctx);
		if (stroke.after) stroke.after = pixels(wholeOf(paint), stroke.rect!);
		paint.used = grown(paint.used, stroke.rect);
	}
}

/** This person's strokes that are in the saved board are safe, and no longer kept. */
export function confirmPaint(boardId: string): void {
	for (const paint of paintLayers.values()) {
		const safe = paint.boardId === boardId ? strokesIn(paint, boardStore.getSavedLayer(boardId, paint.layerId)) : 0;
		if (!safe) continue;
		const now = paint.strokes.slice(paint.brought, safe);
		paint.strokes = paint.strokes.slice(safe);
		paint.brought = Math.max(0, paint.brought - safe);
		if (paint.strokes.length === paint.brought) paint.without = null;
		else if (now.length) paint.without = painted(paint.without!, now);
	}
}

/** Boards with something painted that could not be stored. It waits for the next stroke or connection. */
export const paintHeld = writable<string[]>([]);
function tell(paint: PaintLayer, failed: boolean): void {
	paint.failed = failed;
	paintHeld.set([...paintLayers.values()].filter((one) => one.failed).map(({ boardId }) => boardId));
}

const storing = new Map<string, Promise<void>>();

/** The stroke is done: store the layer's picture. */
export function commitRasterLayer(boardId: string, layerId: string): Promise<void> {
	endStroke(layerId, boardId);
	return store(boardId, layerId);
}

/** One upload at a time. What is painted meanwhile goes with the next. */
function store(boardId: string, layerId: string): Promise<void> {
	const name = nameOf(boardId, layerId);
	const task = (storing.get(name) ?? Promise.resolve()).then(() => storePicture(boardId, layerId)).catch((error) => {
		const paint = paintOf(layerId, boardId);
		if (paint) tell(paint, true);
		console.warn('[Whiteboard] A paint layer could not be stored:', error);
	});
	storing.set(name, task);
	return task;
}

async function pngOf({ canvas }: Part): Promise<Blob> {
	const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
	if (!blob) throw new Error('The picture could not be made');
	return blob;
}

/** Whether the stored picture of this layer is on screen here. */
export const isPaintHere = (boardId: string, { id, assetUrl }: WhiteboardLayer): boolean => paintOf(id, boardId)?.assetUrl === assetUrl;

/** Whether this person painted something on it that is on no server. */
export function lacksPaint(boardId: string, layerId: string): boolean {
	const paint = paintOf(layerId, boardId);
	return !!paint && waits(paint);
}

/** What this layer shows here as a picture, with the strokes that are not stored. Null: its stored picture has not loaded, or it is empty. */
export async function pictureHere(boardId: string, layer: WhiteboardLayer): Promise<{ data: Blob; place: Partial<WhiteboardLayer> } | null> {
	const paint = paintOf(layer.id, boardId);
	if (!paint?.used || !isPaintHere(boardId, layer)) return null;
	const picture = copyOf(paint), { canvas: { width, height }, rect } = picture;
	return { data: await pngOf(picture), place: { pixelWidth: width, pixelHeight: height, assetOffsetX: rect!.minX, assetOffsetY: rect!.minY } };
}

async function storePicture(boardId: string, layerId: string): Promise<void> {
	for (;;) {
		const paint = paintOf(layerId, boardId), layer = boardStore.getLayer(boardId, layerId);
		if (!paint || !layer || !waits(paint) || openStroke(layerId, boardId)) return;
		if (layer.assetUrl !== paint.assetUrl) {
			// Without the stored picture under it this one would lack what that holds.
			await hydrateRasterLayer(boardId, layer);
			continue;
		}
		const picture = copyOf(paint), rect = picture.rect!, last = paint.strokes.at(-1)!, blob = await pngOf(picture);
		const upload = await uploadWhiteboardImage(boardId, new File([blob], `${layerId}.png`, { type: 'image/png' }));
		const now = boardStore.getLayer(boardId, layerId);
		if (!now || paintOf(layerId, boardId) !== paint) return;
		// Somebody else's came meanwhile, and this one lacks what it holds.
		if (now.assetUrl !== layer.assetUrl || paint.assetUrl !== layer.assetUrl) continue;
		// The saved one is always named: others take no picture that does not go on from it.
		const holds = holdsAfter(now, upload.fileId, MAKER, boardStore.getSavedLayer(boardId, layerId)?.assetId);
		last.pictures.push(upload.fileId);
		paint.assetUrl = upload.fileUrl;
		boardStore.setLayerPicture(boardId, layerId, {
			mode: 'raster',
			assetId: upload.fileId,
			assetUrl: upload.fileUrl,
			pixelWidth: picture.canvas.width,
			pixelHeight: picture.canvas.height,
			assetOffsetX: rect.minX,
			assetOffsetY: rect.minY,
			holds,
			revision: (now.revision || 0) + 1
		});
		tell(paint, false);
	}
}

/** Whether something was painted on this board that is not stored. */
export function hasUnstoredPaint(boardId: string): boolean {
	return [...paintLayers.values()].some((paint) => paint.boardId === boardId && waits(paint) && !!boardStore.getLayer(boardId, paint.layerId));
}

/** The layers something was painted on that is not stored. */
export const unstoredPaint = (boardId: string): string[] => [...paintLayers.values()].filter((paint) => paint.boardId === boardId && waits(paint)).map(({ layerId }) => layerId);

/** Store what waits on this board: the connection is back, or the person has `left` and goes on with no stroke. */
export async function commitUnsentLayers(boardId: string, left = false): Promise<void> {
	await Promise.all([...paintLayers.values()].filter((paint) => paint.boardId === boardId && waits(paint))
		.map(({ layerId }) => left ? commitRasterLayer(boardId, layerId) : store(boardId, layerId)));
}

export function clearRasterLayerCache(boardId: string): void {
	for (const [name, paint] of paintLayers) if (paint.boardId === boardId) paintLayers.delete(name);
	paintHeld.update((held) => held.filter((one) => one !== boardId));
}
