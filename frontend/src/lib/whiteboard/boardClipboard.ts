import { onAuthSessionCleared } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
import { get } from 'svelte/store';
import { fetchPicture, isFileOf } from './boardFiles';
import { boardStore } from './boardStore';
import type { WhiteboardLayer } from './boardTypes';
import type { BoardElement, ImageElement } from './elementTypes';
import { isFlowLink } from './flowMap';
import { readElements } from './fromOutside';
import { uploadWhiteboardImage } from './imageImports';
import { sortWhiteboardLayers } from './layers';

/** What Ctrl+C on a board puts into the clipboard, for this board or another one. */
export interface Carried {
	/** Which board of which server, as a number: the address of the server is nobody's business. */
	board: number;
	elements: BoardElement[];
}

const KIND = 'application/x-wabi-board', MOST = 5000;

/** Two servers can have a room of the same name. */
const placeOf = (board: string): number => [...`${getServerUrl()} ${board}`].reduce((sum, sign) => (Math.imul(sum, 31) + sign.codePointAt(0)!) | 0, 7);

/** What is selected, in the order it is drawn. A link comes along when both of its parts do. */
export function chosen({ elements, layers, selection }: { elements: BoardElement[]; layers: WhiteboardLayer[]; selection: Set<string> }): BoardElement[] {
	const order = new Map(sortWhiteboardLayers(layers).map(({ id }, at) => [id, at]));
	return elements
		.filter((el) => isFlowLink(el) ? selection.has(el.fromId) && selection.has(el.toId) : selection.has(el.id))
		.sort((a, b) => (order.get(a.layerId) ?? -1) - (order.get(b.layerId) ?? -1) || a.zIndex - b.zIndex);
}

/** The words of it, as one reads them. So a text can be pasted into a message too. */
const wordsOf = (elements: BoardElement[]): string => elements
	.map((el) => ({ x: el.x, y: el.y, words: el.type === 'text' ? el.text : el.type === 'code' ? el.code : '' }))
	.filter(({ words }) => words).sort((a, b) => a.y - b.y || a.x - b.x).map(({ words }) => words).join('\n');

/** The pictures this page took last, and from which board. They were on it, so they may go back when they are cut out. */
let taken = { board: 0, pictures: new Set<string>() };
const picturesOf = (elements: BoardElement[]): Set<string> => new Set(elements.map((el) => el.type === 'image' ? el.src : ''));

/** What was copied on a board last. A button may not look for our own kind in the clipboard, so this page remembers it. */
let copied: { carried: string; words: string } | null = null;
/** Nothing else can have been copied since: this page was in front all the time. */
let newest = false;
/** Something else may be in the clipboard by now. */
export const copiedElsewhere = (): void => { newest = false; };
// Whoever signs in next on this page gets nothing of it.
onAuthSessionCleared(() => {
	copied = null;
	newest = false;
	taken = { board: 0, pictures: new Set() };
});

/** The answer is what it took. Nothing: nothing is selected, and the clipboard stays as it is. */
export function putInClipboard(clipboard: Pick<DataTransfer, 'setData'>, board: string, state: Parameters<typeof chosen>[0]): string[] {
	const elements = chosen(state).slice(0, MOST);
	if (!elements.length) return [];
	taken = { board: placeOf(board), pictures: picturesOf(elements) };
	copied = { carried: JSON.stringify({ board: placeOf(board), elements } satisfies Carried), words: wordsOf(elements) };
	newest = true;
	clipboard.setData(KIND, copied.carried);
	if (copied.words) clipboard.setData('text/plain', copied.words);
	return elements.map(({ id }) => id);
}

/** For a button. Where the browser does not let it copy like Ctrl+C, at least the words go into the clipboard, and what was there before goes. */
export function copyByButton(board: string, state: Parameters<typeof chosen>[0]): string[] {
	const ids = putInClipboard({ setData: () => undefined }, board, state);
	if (ids.length) void navigator.clipboard?.writeText(copied!.words).catch(() => undefined);
	return ids;
}

/**
 * For a button: what was copied on a board, or a picture or words from elsewhere when those are newer. The browser asks
 * the person before it shows the clipboard, so it is only looked into when something else can be in it. Null: there is nothing.
 */
export async function pasteByButton(): Promise<Carried | File | string | null> {
	const ours = () => copied && readCarried(copied.carried);
	if (newest && copied) return ours();
	try {
		for (const item of await navigator.clipboard.read()) {
			const kind = item.types.find((type) => type.startsWith('image/'));
			if (kind) return new File([await item.getType(kind)], `picture.${kind.slice(6).replace(/\W.*/, '')}`, { type: kind });
			const words = item.types.includes('text/plain') ? await (await item.getType('text/plain')).text() : '';
			// Windows gives lines back with another end.
			if (words.trim() && words.replaceAll('\r\n', '\n') !== copied?.words) return words;
		}
	} catch { /* not on a plain http address, or the person said no */ }
	return ours();
}

export const takeFromClipboard = (clipboard: DataTransfer): Carried | null => readCarried(clipboard.getData(KIND));

function readCarried(text: string): Carried | null {
	try {
		const { board, elements } = JSON.parse(text || 'null') ?? {}, read = readElements(elements, MOST);
		return read.length ? { board: Number(board), elements: read } : null;
	} catch {
		return null;
	}
}

/**
 * A picture belongs to the board it was put on, and only who may open that one sees it. So another board gets files of
 * its own. `missing`: so many could not be brought along. Fonts of the other board are left out. Any page can put
 * something in the clipboard that says it is from this board: a picture that is not from here is treated as any other.
 */
export async function forBoard({ board, elements }: Carried, to: string): Promise<{ elements: BoardElement[]; missing: number }> {
	const same = board === placeOf(to), here = picturesOf(same ? get(boardStore).elements : []), back = same && taken.board === board ? taken.pictures : here;
	const files = new Map<string, Promise<Pick<ImageElement, 'src' | 'assetId'> | null>>();
	const copy = async ({ src }: ImageElement) => {
		const picture = await fetchPicture(src);
		if (!picture) return null;
		const { fileUrl, fileId } = await uploadWhiteboardImage(to, picture);
		return { src: fileUrl, assetId: fileId };
	};
	const all = await Promise.all(elements.map(async (el): Promise<BoardElement | null> => {
		if (el.type === 'text' && !same) return { ...el, fontId: undefined };
		if (el.type !== 'image' || here.has(el.src) || back.has(el.src) || (same && isFileOf(to, el.src))) return el;
		if (!files.has(el.src)) files.set(el.src, copy(el).catch(() => null));
		const file = await files.get(el.src);
		return file ? { ...el, ...file } : null;
	}));
	const there = all.filter((el): el is BoardElement => el !== null);
	return { elements: there, missing: all.length - there.length };
}
