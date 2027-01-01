import { limitRefusalText } from '$lib/limitRefusal';
import { getServerUrl } from '$lib/serverUrl';
import { withoutPlace } from '$lib/privacy/photoPlace';
import { signIn } from './boardFiles';
import type { WhiteboardLayer, WhiteboardViewport } from './boardTypes';
import type { BoardElement, ImageElement } from './elementTypes';
import { generateElementId } from './elementTypes';
import { sortWhiteboardLayers } from './layers';

export interface UploadedWhiteboardImage {
	fileId: string;
	fileUrl: string;
	fileName: string;
	fileSize: number;
	mimeType: string;
	naturalWidth: number;
	naturalHeight: number;
}

async function readImageDimensions(file: File): Promise<{ width: number; height: number }> {
	const objectUrl = URL.createObjectURL(file);
	const img = new Image();
	img.src = objectUrl;
	return await new Promise((resolve) => {
		img.onload = () => {
			URL.revokeObjectURL(objectUrl);
			resolve({
				width: img.naturalWidth || 300,
				height: img.naturalHeight || 200
			});
		};
		img.onerror = () => {
			URL.revokeObjectURL(objectUrl);
			resolve({ width: 300, height: 200 });
		};
		setTimeout(() => {
			URL.revokeObjectURL(objectUrl);
			resolve({ width: 300, height: 200 });
		}, 5000);
	});
}

/** The server was away or busy, and has not said no to this picture. 507 is a no: there is no room for it. */
export function mayWorkLater(error: unknown): boolean {
	const { status } = error as { status?: number };
	return error instanceof TypeError || (status !== undefined && ((status >= 500 && status !== 507) || status === 408 || status === 429));
}

/** The server takes no larger ones. */
const LARGEST_PICTURE = 10 * 1024 * 1024;

export async function uploadWhiteboardImage(boardId: string, file: File): Promise<UploadedWhiteboardImage> {
	// Said at once, and not after ten megabytes went over a slow line.
	if (file.size > LARGEST_PICTURE) throw Object.assign(new Error('File too large'), { status: 413 });
	file = await withoutPlace(file);
	const formData = new FormData();
	formData.append('file', file, file.name);
	const response = await fetch(
		`${getServerUrl()}/api/whiteboard/boards/${encodeURIComponent(boardId)}/images`,
		{
		method: 'POST',
		headers: signIn(),
		body: formData
		}
	);
	const payload = await response.json().catch(() => ({}));
	if (!response.ok) {
		throw Object.assign(new Error(
			limitRefusalText(payload) ?? (typeof payload?.error === 'string' && payload.error.trim().length > 0
				? payload.error
				: `Upload failed (${response.status})`)
		), { status: response.status });
	}

	const fileUrl =
		typeof payload?.fileUrl === 'string'
			? payload.fileUrl
			: typeof payload?.url === 'string'
				? payload.url
				: '';
	if (!fileUrl) {
		throw new Error('Upload did not return a file URL.');
	}

	const dims = await readImageDimensions(file);
	return {
		fileId:
			typeof payload?.fileId === 'string' && payload.fileId.trim().length > 0
				? payload.fileId
				: '',
		fileUrl,
		fileName:
			typeof payload?.fileName === 'string' && payload.fileName.trim().length > 0
				? payload.fileName
				: file.name,
		fileSize:
			typeof payload?.fileSize === 'number' && Number.isFinite(payload.fileSize)
				? payload.fileSize
				: file.size,
		mimeType:
			typeof payload?.mimeType === 'string' && payload.mimeType.trim().length > 0
				? payload.mimeType
				: file.type || 'application/octet-stream',
		naturalWidth: dims.width,
		naturalHeight: dims.height
	};
}

type Box = Pick<ImageElement, 'x' | 'y' | 'width' | 'height'>;
/** How far a picture lies aside of one that has its place, so that both can be taken. In pixels of the screen. */
const STEP = 32;
/** How much of the board one sees. */
export interface Seen { zoom: number; width: number; height: number }

/** Whether `one` covers `other`, but for a little at its sides. */
const covers = (one: Box, other: Box, step: number): boolean => one.x < other.x + step && one.y < other.y + step &&
	one.x + one.width > other.x + other.width - step && one.y + one.height > other.y + other.height - step;

/** Moves a new picture aside while one like it is in its place. Its middle stays on screen, and it goes eight steps at most. */
export function stepAside(picture: Box, others: Box[], { zoom, width, height }: Seen): void {
	const step = STEP / zoom, most = Math.min(8, Math.floor(Math.min(width, height) / 2 / STEP));
	for (let nth = 0; nth < most && others.some((one) => covers(one, picture, step) && covers(picture, one, step)); nth++) { picture.x += step; picture.y += step; }
}

const isSolid = (el: BoardElement): boolean => (el.opacity ?? 1) > 0.95 && (el.type === 'image' || el.type === 'code' || (el.type === 'rect' && !!el.fillColor && el.fillColor !== 'transparent'));

/**
 * Where in the pile the layer of something new goes: over what was put on the board like this before, and under what is
 * drawn, so that one can draw on it. When a thing there would cover it, over everything: it has to be seen.
 */
export function orderForNew(box: Box, elements: BoardElement[], layers: WhiteboardLayer[], zoom: number): number {
	const pile = sortWhiteboardLayers(layers), above = pile.findIndex(({ kind }) => kind === 'content');
	if (!pile.length) return 0;
	const top = pile[pile.length - 1].order + 1, shown = new Set(pile.slice(Math.max(0, above)).filter(({ visible, opacity }) => visible !== false && opacity > 0.95).map(({ id }) => id));
	// From far away the step is larger than the picture, and something small would count as covering it.
	const sides = Math.min(STEP / zoom, box.width / 5, box.height / 5);
	if (above < 0 || elements.some((el) => shown.has(el.layerId) && isSolid(el) && covers(el, box, sides))) return top;
	if (above === 0) return pile[0].order - 1;
	const between = (pile[above - 1].order + pile[above].order) / 2;
	return between > pile[above - 1].order && between < pile[above].order ? between : pile[0].order - 1;
}

export function createWhiteboardImageElement(
	upload: UploadedWhiteboardImage,
	viewport: WhiteboardViewport,
	visibleWidth: number,
	visibleHeight: number
): ImageElement {
	// All of it is on screen, however far one has zoomed in and however small the screen is.
	const scale = Math.min(1, 480 / Math.max(upload.naturalWidth, upload.naturalHeight),
		(visibleWidth * 0.8) / viewport.zoom / upload.naturalWidth, (visibleHeight * 0.8) / viewport.zoom / upload.naturalHeight);
	const least = Math.min(48, 48 / viewport.zoom);
	const width = Math.max(least, upload.naturalWidth * scale);
	const height = Math.max(least, upload.naturalHeight * scale);
	const centerX = viewport.x + visibleWidth / viewport.zoom / 2;
	const centerY = viewport.y + visibleHeight / viewport.zoom / 2;

	return {
		id: generateElementId(),
		type: 'image',
		x: centerX - width / 2,
		y: centerY - height / 2,
		width,
		height,
		rotation: 0,
		zIndex: 1,
		layerId: '',
		opacity: 1,
		strokeColor: '#cbd5e1',
		strokeWidth: 0,
		fillColor: 'transparent',
		createdBy: '',
		updatedAt: Date.now(),
		locked: false,
		src: upload.fileUrl,
		assetId: upload.fileId,
		fileName: upload.fileName,
		mimeType: upload.mimeType,
		naturalWidth: upload.naturalWidth,
		naturalHeight: upload.naturalHeight
	};
}
