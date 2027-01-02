/**
 * The small copy of a photo, made here before the message is sent, for the message list
 * (`small_copies.rs` on the server). The photo itself is sent as it is.
 *
 * It is a help and never a condition: when a copy cannot be made or saved, the message goes without
 * one and shows the photo itself. In an encrypted chat the copy is encrypted like the photo, and its
 * size and key travel inside the message. What the server can still tell there: that the file has a
 * copy, so that it is a photo, and how many bytes the copy has. The app says so
 * (`photo_preview_notice`, and the privacy popover). Who opens a photo it cannot tell there, because
 * the photo is loaded behind its copy whether somebody opens it or not (`message/quietPhotos.ts`).
 */
import { getAuthToken } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
import { whenServerHasTime } from '$lib/api/busyServer';
import { encryptAttachmentForChannel } from '$lib/e2ee';
import { uploadNameOf } from '$lib/fileLinks/uploadLinks';
import type { SmallCopyMeta } from '../../../../../packages/wabi-protocol/src';

/** Enough for the largest place a photo has in the list (420 × 320), also on a sharp screen. */
export const SMALL_EDGE = 960;
/** A photo this small is fast enough by itself. */
const WORTH_IT_BYTES = 150 * 1024;
/** The server takes no more. */
const MOST_BYTES = 500 * 1024;
const TIMEOUT_MS = 20_000;
const PICTURES = ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/bmp'];

export type MadeCopy = { blob: Blob; width: number; height: number };

const wordAt = (bytes: Uint8Array, at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));

/** A copy is one still picture, so a moving one gets none. */
export function moves(start: Uint8Array): boolean {
	if (wordAt(start, 0) === 'RIFF' && wordAt(start, 8) === 'WEBP') return wordAt(start, 12) === 'VP8X' && (start[20] & 2) !== 0;
	if (wordAt(start, 4) === 'ftyp') return wordAt(start, 8) === 'avis';
	if (wordAt(start, 1).startsWith('PNG')) {
		// An animated PNG says so before its first picture.
		const view = new DataView(start.buffer, start.byteOffset, start.byteLength);
		for (let at = 8; at + 8 <= start.length; at += 12 + view.getUint32(at)) {
			const kind = wordAt(start, at + 4);
			if (kind === 'acTL') return true;
			if (kind === 'IDAT') return false;
		}
	}
	return false;
}

export function smallSize(width: number, height: number): { width: number; height: number } {
	const scale = Math.min(1, SMALL_EDGE / Math.max(width, height));
	return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function seeThrough(pixels: Uint8ClampedArray): boolean {
	for (let at = 3; at < pixels.length; at += 4) if (pixels[at] < 255) return true;
	return false;
}

/** Whether a small copy is tried at all. Some still get none, such as a moving picture. */
export function mayGetSmallCopy(file: { type: string; size: number }): boolean {
	return PICTURES.includes(file.type.toLowerCase()) && file.size > WORTH_IT_BYTES;
}

/** Null when there is nothing to gain, or this browser cannot. */
export async function makeSmallCopy(file: File): Promise<MadeCopy | null> {
	if (!mayGetSmallCopy(file) || typeof createImageBitmap !== 'function') return null;
	if (moves(new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer()))) return null;
	const picture = await createImageBitmap(file);
	try {
		const { width, height } = smallSize(picture.width, picture.height);
		const canvas = Object.assign(document.createElement('canvas'), { width, height });
		const draw = canvas.getContext('2d');
		if (!draw) return null;
		draw.imageSmoothingQuality = 'high';
		draw.drawImage(picture, 0, 0, width, height);
		const as = (type: string) => new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.8));
		let blob = await as('image/webp');
		// Safari makes no WebP and answers with a PNG. A JPEG cannot be see-through.
		if (blob?.type !== 'image/webp') blob = seeThrough(draw.getImageData(0, 0, width, height).data) ? null : await as('image/jpeg');
		if (!blob || !['image/webp', 'image/jpeg'].includes(blob.type) || blob.size > Math.min(MOST_BYTES, file.size * 0.7)) return null;
		return { blob, width, height };
	} finally {
		picture.close();
	}
}

async function save(fileUrl: string, bytes: Blob, size: string, signal?: AbortSignal): Promise<boolean> {
	const name = uploadNameOf(fileUrl);
	// Both once: a second try after a pause must not go to another server with this one's key.
	const token = getAuthToken(), server = getServerUrl();
	if (!name || !token) return false;
	const inTime = AbortSignal.timeout(TIMEOUT_MS);
	// A browser from before `any` keeps the member's Stop.
	const stop = signal && AbortSignal.any ? AbortSignal.any([signal, inTime]) : (signal ?? inTime);
	const response = await whenServerHasTime(() => fetch(`${server}/api/upload/small/${encodeURIComponent(name)}${size}`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
		body: bytes,
		signal: stop
	}), stop);
	return response.ok;
}

/**
 * Make and save the small copy of a photo that was just uploaded as `fileUrl`. The answer goes with
 * the message; undefined without a copy. It never fails: whoever sends looks after its own Stop.
 */
export async function addSmallCopy(
	photo: { file: File; fileUrl: string; channelId: string; encrypted: boolean; signal?: AbortSignal },
	make: typeof makeSmallCopy = makeSmallCopy
): Promise<SmallCopyMeta | undefined> {
	try {
		const made = await make(photo.file);
		if (!made || photo.signal?.aborted) return undefined;
		const { blob, width, height } = made;
		if (!photo.encrypted) {
			return (await save(photo.fileUrl, blob, `?width=${width}&height=${height}`, photo.signal)) ? { width, height } : undefined;
		}
		const sealed = await encryptAttachmentForChannel(photo.channelId, new File([blob], 'small', { type: blob.type }));
		// The chat stopped encrypting meanwhile. A readable copy of an encrypted photo is never sent.
		if (!sealed) return undefined;
		return (await save(photo.fileUrl, sealed.file, '', photo.signal)) ? { width, height, encryption: sealed.metadata } : undefined;
	} catch (error) {
		console.warn('No small copy of this photo; the photo itself is shown:', error);
		return undefined;
	}
}
