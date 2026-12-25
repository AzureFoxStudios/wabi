import { fetchUpload } from '../fileLinks/fetchSigned';
import { derived, get, writable } from 'svelte/store';
import { activeLayerId, boardStore } from './boardStore';
import type { WhiteboardLayer } from './boardTypes';
import { uploadWhiteboardImage } from './imageImports';
import { getAuthToken, getGuestSessionId } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';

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
	/** The pictures it was stored in, and when the last one was. Without `storedAt` it waits. */
	pictures: string[];
	storedAt?: number;
}

/**
 * A paint layer as it is here. The others get it as one picture of everything on it, so a picture is
 * made only on top of the stored one: `assetUrl` says which that is.
 */
interface PaintLayer {
	boardId: string;
	bitmap: HTMLCanvasElement;
	/** The area of the stored picture together with every stroke since. */
	used: Rect | null;
	assetUrl?: string;
	/** The layer without the strokes that wait. Null while none does. */
	stored: Part | null;
	/** The strokes that wait, and for a moment those that are stored. */
	strokes: Stroke[];
	/** They could not be stored, or not be put on the stored picture because that did not load. */
	failed?: boolean;
}

const paintLayers = new Map<string, PaintLayer>();

/** For so long a picture of somebody else can come that was made before they knew of a stroke stored here. */
const CROSSING_MS = 10_000;
/** How many earlier pictures one names. */
const NAMED_PICTURES = 40;

function paintLayer(boardId: string, layerId: string): PaintLayer {
	let paint = paintLayers.get(layerId);
	if (paint) return paint;
	const bitmap = document.createElement('canvas');
	bitmap.width = RASTER_WIDTH;
	bitmap.height = RASTER_HEIGHT;
	bitmap.dataset.whiteboardRasterLayer = layerId;
	paint = { boardId, bitmap, used: null, stored: null, strokes: [] };
	paintLayers.set(layerId, paint);
	return paint;
}

const waiting = (paint: PaintLayer): Stroke[] => paint.strokes.filter(({ storedAt }) => !storedAt);
const openStroke = (layerId: string): Stroke | undefined => paintLayers.get(layerId)?.strokes.find(({ under }) => under);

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

const wholeOf = ({ bitmap }: PaintLayer): Part => ({ canvas: bitmap, rect: WHOLE });
const copyOf = (paint: PaintLayer): Part => cut(wholeOf(paint), paint.used);

function pixels(from: Part, rect: Rect): ImageData {
	const { canvas } = cut(from, rect);
	return canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
}

// ---------------------------------------------------------------------------
// Strokes, and taking them back
//
// A parallel, independent stack (the vector element stack in boardUndo.ts is
// untouched). One entry per stroke: the pixels in the stroke's area before it
// and after it.
// ---------------------------------------------------------------------------

const MAX_RASTER_UNDO_ENTRIES = 30;
const MAX_RASTER_UNDO_BYTES = 32 * 1024 * 1024;

const rasterSteps = writable<{ undo: Stroke[]; redo: Stroke[] }>({ undo: [], redo: [] });
export const rasterCanUndo = derived([activeLayerId, rasterSteps], ([id, { undo }]) => undo.some(({ layerId }) => layerId === id));
export const rasterCanRedo = derived([activeLayerId, rasterSteps], ([id, { redo }]) => redo.some(({ layerId }) => layerId === id));

/** Call before the stroke's first dab. */
export function beginRasterStroke(layerId: string): void {
	endStroke(layerId);
	const paint = paintLayer(get(boardStore).boardId, layerId);
	const under = copyOf(paint);
	paint.stored ??= under;
	paint.strokes.push({ layerId, rect: null, dabs: [], under, pictures: [] });
}

function endStroke(layerId: string): void {
	const stroke = openStroke(layerId), paint = paintLayers.get(layerId);
	if (!stroke || !paint) return;
	const under = stroke.under!, rect = stroke.rect;
	stroke.under = undefined;
	if (!rect) {
		// Nothing was painted, for example on a locked layer.
		paint.strokes = paint.strokes.filter((one) => one !== stroke);
		if (!waiting(paint).length) paint.stored = null;
		return;
	}
	stroke.before = pixels(under, rect);
	stroke.after = pixels(wholeOf(paint), rect);
	rasterSteps.update(({ undo, redo }) => {
		const kept = [...undo, stroke], size = ({ before }: Stroke) => 2 * (before?.data.byteLength ?? 0);
		let total = kept.reduce((sum, one) => sum + size(one), 0);
		while (kept.length > MAX_RASTER_UNDO_ENTRIES || (total > MAX_RASTER_UNDO_BYTES && kept.length > 1)) {
			const gone = kept.shift()!;
			total -= size(gone);
			gone.before = gone.after = undefined;
		}
		return { undo: kept, redo: redo.filter((one) => one.layerId !== layerId) };
	});
}

/** Where the layer looks as in `from`, it looks as in `to` afterwards. What was painted over it since stays. */
function exchange(ctx: CanvasRenderingContext2D, rect: Rect, from: ImageData | undefined, to: ImageData | undefined): void {
	if (!from || !to) return;
	const now = pixels({ canvas: ctx.canvas, rect: WHOLE }, rect);
	const [is, was, then] = [now, from, to].map(({ data }) => new Uint32Array(data.buffer));
	for (let i = 0; i < is.length; i += 1) if (is[i] === was[i]) is[i] = then[i];
	ctx.putImageData(now, rect.minX, rect.minY);
}

/** One step on the paint layer that is chosen. False when there is none, so that the drawing takes one. */
function step(kind: 'undo' | 'redo'): boolean {
	const { boardId, activeLayerId: layerId, layers } = get(boardStore);
	const stroke = get(rasterSteps)[kind].findLast((one) => one.layerId === layerId), paint = paintLayers.get(layerId);
	const layer = layers.find((candidate) => candidate.id === layerId), rect = stroke?.rect;
	if (!rect || !paint || layer?.locked || layer?.lockPixels || layer?.lockAlpha) return false;
	if (openStroke(layerId)) return true;
	const other = kind === 'undo' ? 'redo' : 'undo';
	rasterSteps.update((steps) => ({ ...steps, [kind]: steps[kind].filter((one) => one !== stroke), [other]: [...steps[other], stroke] }));
	const dab: Dab = (ctx) => kind === 'undo' ? exchange(ctx, rect, stroke.after, stroke.before) : exchange(ctx, rect, stroke.before, stroke.after);
	paint.stored ??= copyOf(paint);
	dab(paint.bitmap.getContext('2d')!);
	paint.strokes.push({ layerId, rect, dabs: [dab], pictures: [] });
	boardStore.repaint();
	void store(boardId, layerId);
	return true;
}

export const rasterUndo = (): boolean => step('undo');
export const rasterRedo = (): boolean => step('redo');

/**
 * The area of the stroke being painted (board space), or null. The renderer uses this
 * to clip recomposites to just the region the in-flight stroke touched.
 */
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
	const gradient = ctx.createRadialGradient(radius, radius, 0, radius, radius, radius);
	gradient.addColorStop(0, parseColor(color));
	gradient.addColorStop(Math.max(0.01, edge), parseColor(color));
	gradient.addColorStop(1, 'transparent');
	ctx.fillStyle = gradient;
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
	const paint = paintLayers.get(layerId)!, stroke = openStroke(layerId)!;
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
	const bitmap = paintLayers.get(layerId)?.bitmap;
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
	const headers: HeadersInit = {};
	const token = getAuthToken();
	const sessionId = token ? null : getGuestSessionId();
	if (token) headers.Authorization = `Bearer ${token}`;
	if (!token && sessionId) headers['X-Session-Id'] = sessionId;
	const response = await fetchUpload(new URL(assetUrl, getServerUrl()).href, { headers });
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
	const { id, assetUrl: url } = layer;
	if (paintLayers.get(id)?.assetUrl === url) return Promise.resolve();
	const show = (picture: HTMLImageElement | null) => {
		// Another one can have come meanwhile.
		const now = boardStore.getLayer(boardId, id);
		if (!now || now.assetUrl !== url) return;
		const paint = paintLayer(boardId, id);
		place(paint, now, picture);
		boardStore.repaint();
		if (waiting(paint).length) void store(boardId, id);
	};
	if (!url) {
		show(null);
		return Promise.resolve();
	}
	const under = loading.get(id);
	if (under?.url === url) return under.done;
	const done = loadPicture(url).then(show).finally(() => {
		if (loading.get(id)?.url === url) loading.delete(id);
	});
	loading.set(id, { url, done });
	return done;
}

/** The layer as it is stored, and on top of it this person's strokes that the stored picture does not hold. */
function place(paint: PaintLayer, layer: WhiteboardLayer, picture: HTMLImageElement | null): void {
	const { assetId, holds, assetOffsetX, assetOffsetY, pixelWidth = RASTER_WIDTH, pixelHeight = RASTER_HEIGHT } = layer;
	// An older app sends only the area of its last stroke, and leaves `holds` as it was.
	const complete = !picture || (!!holds && holds.at(-1) === assetId);
	const missing = paint.strokes.filter(({ pictures, storedAt }) => complete
		? !pictures.some((one) => holds?.includes(one)) && (!storedAt || storedAt > Date.now() - CROSSING_MS)
		: !storedAt);
	const stored = paint.stored ?? copyOf(paint);
	const ctx = paint.bitmap.getContext('2d')!;
	ctx.clearRect(0, 0, RASTER_WIDTH, RASTER_HEIGHT);
	paint.used = null;
	if (!complete) {
		draw(ctx, stored);
		paint.used = stored.rect;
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
	paint.strokes = missing;
	paint.stored = missing.length ? copyOf(paint) : null;
	for (const stroke of missing) {
		stroke.storedAt = undefined;
		if (stroke.under) stroke.under = copyOf(paint);
		if (stroke.before) stroke.before = pixels(wholeOf(paint), stroke.rect!);
		for (const dab of stroke.dabs) dab(ctx);
		if (stroke.after) stroke.after = pixels(wholeOf(paint), stroke.rect!);
		paint.used = grown(paint.used, stroke.rect);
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
	endStroke(layerId);
	return store(boardId, layerId);
}

/** One upload at a time. What is painted meanwhile goes with the next. */
function store(boardId: string, layerId: string): Promise<void> {
	const task = (storing.get(layerId) ?? Promise.resolve()).then(() => storePicture(boardId, layerId)).catch((error) => {
		const paint = paintLayers.get(layerId);
		if (paint) tell(paint, true);
		console.warn('[Whiteboard] A paint layer could not be stored:', error);
	});
	storing.set(layerId, task);
	return task;
}

async function storePicture(boardId: string, layerId: string): Promise<void> {
	for (;;) {
		const paint = paintLayers.get(layerId), layer = boardStore.getLayer(boardId, layerId);
		const strokes = paint ? waiting(paint) : [];
		if (!paint || !layer || !strokes.length || openStroke(layerId)) return;
		if (layer.assetUrl !== paint.assetUrl) {
			// Without the stored picture under it this one would lack what that holds.
			await hydrateRasterLayer(boardId, layer);
			continue;
		}
		const picture = copyOf(paint), rect = picture.rect!;
		const blob = await new Promise<Blob | null>((resolve) => picture.canvas.toBlob(resolve, 'image/png'));
		if (!blob) throw new Error('The picture could not be made');
		const upload = await uploadWhiteboardImage(boardId, new File([blob], `${layerId}.png`, { type: 'image/png' }));
		const now = boardStore.getLayer(boardId, layerId);
		if (!now || paintLayers.get(layerId) !== paint) return;
		// Somebody else's came meanwhile, and this one lacks what it holds.
		if (now.assetUrl !== layer.assetUrl) continue;
		const holds = [...new Set([...(now.holds ?? []), ...strokes.flatMap(({ pictures }) => pictures), upload.fileId])].slice(-NAMED_PICTURES);
		for (const stroke of strokes) {
			stroke.pictures.push(upload.fileId);
			stroke.storedAt = Date.now();
		}
		paint.strokes = paint.strokes.filter(({ storedAt }) => !storedAt || storedAt > Date.now() - CROSSING_MS);
		paint.assetUrl = upload.fileUrl;
		paint.stored = waiting(paint).length ? picture : null;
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
	return [...paintLayers].some(([layerId, paint]) => paint.boardId === boardId && waiting(paint).length > 0 && !!boardStore.getLayer(boardId, layerId));
}

/** Store what waits on this board: the connection is back, or the person has `left` and goes on with no stroke. */
export async function commitUnsentLayers(boardId: string, left = false): Promise<void> {
	await Promise.all([...paintLayers].filter(([, paint]) => paint.boardId === boardId && waiting(paint).length > 0)
		.map(([layerId]) => left ? commitRasterLayer(boardId, layerId) : store(boardId, layerId)));
}

export function clearRasterLayerCache(): void {
	paintLayers.clear();
	rasterSteps.set({ undo: [], redo: [] });
	paintHeld.set([]);
}
