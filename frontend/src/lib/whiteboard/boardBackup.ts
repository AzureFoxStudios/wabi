import { get } from 'svelte/store';
import { asPicture, dataIn, fetchPicture } from './boardFiles';
import { pictureFile } from './boardRenderer';
import { bytesOf, bytesOfList } from './boardSize';
import { boardStore, type BoardDocument } from './boardStore';
import type { WhiteboardLayer } from './boardTypes';
import type { BoardElement } from './elementTypes';
import { isFlowLink } from './flowMap';
import { readElements } from './fromOutside';
import { uploadWhiteboardImage } from './imageImports';
import { holdsAfter, layerToDrawOn, MAKER, MAX_WHITEBOARD_LAYERS, normalizeWhiteboardLayer, sortWhiteboardLayers } from './layers';
import { lacksPaint, pictureHere } from './rasterLayers';

// A board as a file. Its pictures are in it, so it can be loaded into any board, on any server. Older ones have none:
// those only have the address of each picture, and that still works as long as the server has it.

interface Backup {
	/** The board it was made of. */
	board: string;
	elements: BoardElement[];
	layers: WhiteboardLayer[];
	/** The ids of what this app cannot read. */
	unread: string[];
	canvasBgColor?: string;
	/** Each as a data address, by the address it had. */
	pictures: Map<string, string>;
}

const MOST = 50_000, AT_ONCE = 4;
/** The most bytes of such a file. A larger one would take all the memory of a phone. */
export const BACKUP_BYTES = 200 * 1024 * 1024;
/** `done` of `all` pictures are fetched, or sent. */
export type Progress = (done: number, all: number) => void;

/** The address of paint that was taken from the screen. */
const HERE = 'paint:';
/** So wide and high is a paint layer. */
const PAINT = 2048;
/** The new address of a picture and its id take about this much. */
const ADDRESS_BYTES = 250;

const addressOf = (data: Blob): Promise<string> => new Promise((resolve, reject) => {
	const reader = new FileReader();
	reader.onload = () => resolve(reader.result as string);
	reader.onerror = () => reject(reader.error);
	reader.readAsDataURL(data);
});

/** From here if it is on screen, else from the server. An address on another server is never asked. */
async function pictureAt(address: string): Promise<File | null> {
	const here = pictureFile(address);
	return here ? asPicture(here) : fetchPicture(address).catch(() => null);
}

/** A line that breaks for a moment does not cost a picture. */
const PAUSES_MS = [500, 3000];
async function send(boardId: string, picture: File, may: () => boolean): Promise<{ url: string; id: string } | null> {
	for (const pause of [...PAUSES_MS, 0]) {
		const file = await uploadWhiteboardImage(boardId, picture).catch(() => null);
		if (file) return { url: file.fileUrl, id: file.fileId };
		if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
		if (!may()) return null;
	}
	return null;
}

/** A few at a time, in their order. */
async function forEach<T>(all: T[], run: (one: T) => Promise<void>, progress?: Progress): Promise<void> {
	const left = all.values();
	let done = 0;
	progress?.(0, all.length);
	await Promise.all(Array.from({ length: AT_ONCE }, async () => { for (const one of left) { await run(one); progress?.(done += 1, all.length); } }));
}

const isPaint = ({ mode, assetUrl }: WhiteboardLayer): boolean => mode === 'raster' && !!assetUrl;
const picturesOf = (elements: BoardElement[], layers: WhiteboardLayer[]): string[] =>
	[...new Set([...elements.map((el) => el.type === 'image' ? el.src : ''), ...layers.filter(isPaint).map(({ assetUrl }) => assetUrl!)])].filter(Boolean);

/**
 * `missing`: so many pictures and paint layers could not be fetched, or lack what this person painted last. `large`: or
 * would have made the file larger than `most`, and it could not be loaded again.
 */
export async function makeBackup(board: BoardDocument, progress?: Progress, most = BACKUP_BYTES): Promise<{ text: string; missing: number; large: boolean }> {
	const pictures: Record<string, string> = {};
	const skipped = new Set<string | undefined>();
	let missing = 0, large = false, left = most - 2 * bytesOf(board);
	const put = async (address: string, picture: Blob): Promise<boolean> => {
		const data = await addressOf(picture), fits = data.length + address.length + 10 <= left;
		if (fits) [pictures[address], left] = [data, left - data.length - address.length - 10];
		else [missing, large] = [missing + 1, true];
		return fits;
	};
	// Paint as it is here: some of it may be on no server.
	const layers = await Promise.all(board.layers.map(async (layer): Promise<WhiteboardLayer> => {
		const here = layer.mode === 'raster' ? await pictureHere(board.boardId, layer).catch(() => null) : null;
		if (!here) {
			if (lacksPaint(board.boardId, layer.id)) missing += 1;
			return layer;
		}
		const assetUrl = `${HERE}${layer.id}`;
		if (!(await put(assetUrl, here.data))) skipped.add(layer.assetUrl);
		return assetUrl in pictures ? { ...layer, ...here.place, assetUrl, assetId: undefined, holds: undefined } : layer;
	}));
	await forEach(picturesOf(board.elements, layers).filter((address) => !(address in pictures) && !skipped.has(address) && !dataIn(address)), async (address) => {
		const picture = await pictureAt(address);
		if (picture) await put(address, picture);
		else missing += 1;
	}, progress);
	return { text: JSON.stringify({ ...board, layers, pictures }), missing, large };
}

/** Each once. Two layers with one id would break the list of layers for everybody. */
const once = <T extends { id: string }>(all: T[]): T[] => [...new Map(all.map((one) => [one.id, one])).values()];

/** Paint lies within its layer. Elsewhere it could not be drawn, nor painted on. */
function within(layer: WhiteboardLayer): WhiteboardLayer {
	const { assetOffsetX: x = 0, assetOffsetY: y = 0, pixelWidth: width = PAINT - x, pixelHeight: height = PAINT - y, order, createdAt } = layer;
	const numbers = { order: Math.abs(order) < 1e9 ? order : 0, createdAt: Math.abs(createdAt) < 1e15 ? createdAt : Date.now() };
	const inside = x >= 0 && y >= 0 && width >= 1 && height >= 1 && x + width <= PAINT && y + height <= PAINT;
	return { ...layer, ...numbers, ...(!inside && { assetOffsetX: undefined, assetOffsetY: undefined, pixelWidth: undefined, pixelHeight: undefined }) };
}

/** Null if this is none. */
export function readBackup(text: string): Backup | null {
	let from: Record<string, unknown> | null;
	try {
		from = JSON.parse(text);
	} catch {
		return null;
	}
	if (!from || typeof from !== 'object' || !Array.isArray(from.elements) || !Array.isArray(from.layers)) return null;
	const layers = from.layers.slice(0, 200).map((one, index) => one && typeof one === 'object' ? normalizeWhiteboardLayer(one, index) : null).filter((one) => one !== null).map(within);
	const elements = once(readElements(from.elements, MOST)), read = new Set(elements.map(({ id }) => id));
	const unread = new Set(from.elements.map((one) => one?.id).filter((id) => typeof id === 'string' && !read.has(id)));
	const pictures = Object.entries(from.pictures && typeof from.pictures === 'object' ? from.pictures : {}).filter(([, data]) => typeof data === 'string' && data.startsWith('data:image/'));
	return {
		board: String(from.boardId), elements, layers: once(layers), unread: [...unread], pictures: new Map(pictures as [string, string][]),
		...(typeof from.canvasBgColor === 'string' && /^#[0-9a-f]{6}$/i.test(from.canvasBgColor) && { canvasBgColor: from.canvasBgColor })
	};
}

export interface Loaded {
	/** Things and paint layers that came back. */
	added: number;
	/** Pictures and paint layers that could not. */
	missing: number;
	/** Paint layers that are on the board already, maybe with other paint. They stay as they are. */
	kept: number;
	/** So many of those have their paint in the file. */
	held: number;
	/** Paint layers for which the board has too many layers. */
	crowded: number;
	/** Things in the file that this app cannot read, and that are not on the board. */
	unread: number;
}

/** What of a backup is not on the board now. */
function lacking({ elements, layers, unread, pictures }: Backup) {
	const now = get(boardStore), there = new Set(now.elements.map(({ id }) => id)), layersThere = new Map(now.layers.map((layer) => [layer.id, layer]));
	const all = new Set([...there, ...elements.map(({ id }) => id)]);
	const back = elements.filter((el) => !there.has(el.id) && !(isFlowLink(el) && !(all.has(el.fromId) && all.has(el.toId))));
	const used = new Set(back.map(({ layerId }) => layerId)), gone = layers.filter(({ id }) => !layersThere.has(id));
	const kept = layers.filter((layer) => isPaint(layer) && layersThere.has(layer.id) && layersThere.get(layer.id)!.assetUrl !== layer.assetUrl);
	return {
		now, back, paint: gone.filter(isPaint), others: gone.filter((layer) => !isPaint(layer) && used.has(layer.id)).map((layer): WhiteboardLayer => ({ ...layer, mode: 'vector' })),
		unread: unread.filter((id) => !there.has(id)).length,
		kept: kept.length, held: kept.filter(({ assetUrl }) => pictures.has(assetUrl!)).length
	};
}

/**
 * Brings back what is not on the board, where it was. What is there stays as it is, so nothing anybody did since is
 * lost, and all of it is one step to take back. `may`: the board is there, and this person may draw on it. Null: it is
 * not, or not any more. `full`: it is more than the `room` that is left, and the board is as it was.
 */
export async function loadBackup(backup: Backup, boardId: string, { may = () => true, room = () => Infinity, progress }: { may?: () => boolean; room?: () => number; progress?: Progress } = {}): Promise<Loaded | 'full' | null> {
	const allowed = () => get(boardStore).boardId === boardId && may();
	if (!allowed()) return null;
	const { board, pictures, canvasBgColor } = backup, before = lacking(backup);
	const addresses = picturesOf(before.back, before.paint);
	// A picture that is in its address gets a short one.
	const short = before.back.map((el) => el.type === 'image' && el.src.startsWith('data:') ? { ...el, src: '' } : el);
	if (bytesOfList(short) + bytesOf([...before.paint, ...before.others]) + addresses.length * ADDRESS_BYTES > room()) return 'full';

	// The files of a board are its own. This one gets them once more, unless it has them.
	const own = new Set(picturesOf(before.now.elements, before.now.layers)), files = new Map<string, { url: string; id: string }>();
	await forEach(addresses.filter((address) => !own.has(address)), async (address) => {
		// Whoever left does not wait for the rest.
		if (!allowed()) return;
		const picture = await pictureAt(pictures.get(address) ?? address);
		if (!picture || !allowed()) return;
		const file = await send(boardId, picture, allowed);
		if (file) files.set(address, file);
	}, progress);
	if (!allowed()) return null;

	// That took a while: somebody can have brought back some of it, or the same file was loaded twice.
	const { now, back, paint, others, kept, held, unread } = lacking(backup);
	let missing = 0;
	const has = (address: string) => {
		const found = own.has(address) || files.has(address);
		if (!found) missing += 1;
		return found;
	};
	const painted = paint.filter(({ assetUrl }) => has(assetUrl!)).map((layer): WhiteboardLayer => {
		const file = files.get(layer.assetUrl!);
		// It says that this is all there is on it. Otherwise it would go on top of what was painted here before the layer went.
		return file ? { ...layer, assetUrl: file.url, assetId: file.id, holds: holdsAfter({}, file.id, MAKER) } : layer;
	});
	// Paint cannot go anywhere else. A shape without its layer goes where one can draw.
	const fits = [...sortWhiteboardLayers(painted), ...sortWhiteboardLayers(others)].slice(0, Math.max(0, MAX_WHITEBOARD_LAYERS - now.layers.length)), fitting = new Set(fits);
	const layers = new Set([...now.layers, ...fits].map(({ id }) => id)), shapes = now.layers.filter(({ mode }) => mode !== 'raster'), seen = shapes.filter(({ visible }) => visible !== false);
	const elsewhere = layerToDrawOn([seen, shapes, now.layers].find((all) => all.length)!, '', now.activeLayerId);
	const things = back.filter((el) => el.type !== 'image' || has(el.src)).map((el): BoardElement => {
		const file = el.type === 'image' && files.get(el.src), layerId = layers.has(el.layerId) ? el.layerId : elsewhere;
		if (file) return { ...el, layerId, src: file.url, assetId: file.id } as BoardElement;
		// The fonts of a board are its own as well.
		return el.type === 'text' && board !== boardId ? { ...el, layerId, fontId: undefined } : { ...el, layerId };
	});
	if (bytesOfList(things) + bytesOf(fits) > room()) return 'full';
	const added = things.length + fits.filter(isPaint).length, empty = now.elements.length === 0 && !now.layers.some(isPaint);
	if (added) boardStore.bringBack({ elements: things, layers: fits, canvasBgColor: empty ? canvasBgColor : undefined });
	return { added, missing, kept, held, crowded: painted.filter((layer) => !fitting.has(layer)).length, unread };
}
