import { getServerUrl } from '$lib/serverUrl';
import { signIn } from './boardFiles';
import type { WhiteboardViewport } from './boardTypes';
import type { ImageElement } from './elementTypes';
import { generateElementId } from './elementTypes';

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

/** The server was away or busy, and has not said no to this picture. */
export function mayWorkLater(error: unknown): boolean {
	const { status } = error as { status?: number };
	return error instanceof TypeError || (status !== undefined && (status >= 500 || status === 408 || status === 429));
}

/** The server takes no larger ones. */
const LARGEST_PICTURE = 10 * 1024 * 1024;

export async function uploadWhiteboardImage(boardId: string, file: File): Promise<UploadedWhiteboardImage> {
	// Said at once, and not after ten megabytes went over a slow line.
	if (file.size > LARGEST_PICTURE) throw Object.assign(new Error('File too large'), { status: 413 });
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
			typeof payload?.error === 'string' && payload.error.trim().length > 0
				? payload.error
				: `Upload failed (${response.status})`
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
/** How far a picture sticks out from under another one, so that it is seen and can be taken. */
const STEP = 32;

/** Moves a new picture aside while one that is there already covers it. A new one lies behind the others. */
export function stepAside(picture: Box, others: Box[]): void {
	const covered = () => others.some(({ x, y, width, height }) => x < picture.x + STEP && y < picture.y + STEP &&
		x + width > picture.x + picture.width - STEP && y + height > picture.y + picture.height - STEP);
	for (let nth = 0; nth < 100 && covered(); nth++) { picture.x += STEP; picture.y += STEP; }
}

export function createWhiteboardImageElement(
	upload: UploadedWhiteboardImage,
	viewport: WhiteboardViewport,
	visibleWidth: number,
	visibleHeight: number,
	maxZ: number,
	layerId = ''
): ImageElement {
	const maxDim = 480;
	const scale = Math.min(1, maxDim / Math.max(upload.naturalWidth, upload.naturalHeight));
	const width = Math.max(48, upload.naturalWidth * scale);
	const height = Math.max(48, upload.naturalHeight * scale);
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
		zIndex: maxZ + 1,
		layerId,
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
