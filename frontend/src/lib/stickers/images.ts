import { currentServer } from '../fileLinks/uploadLinkStore';
import { readAsset } from './assets';
import { webpAnimation } from './webp';

/** Only a Wabi upload, never a remote host or a proxy endpoint. Do not forward link parameters. */
export function localImage(address: string, server = currentServer()) {
	try {
		const base = new URL(server);
		const url = new URL(address, base);
		if (url.origin !== base.origin || url.username || url.password || !/^https?:$/.test(url.protocol) ||
			!/^\/uploads\/[a-zA-Z0-9_-]+\.(gif|webp|png|apng)$/i.test(url.pathname)) return;
		return url.origin + url.pathname;
	} catch { return; }
}

export function motionFormat(header: Uint8Array): string | undefined {
	const ascii = (i: number, length: number) => String.fromCharCode(...header.subarray(i, i + length));
	if (ascii(0, 4) === 'GIF8') return 'image/gif';
	if (ascii(0, 4) === 'RIFF' && ascii(8, 8) === 'WEBPVP8X' && (header[20] & 2)) return 'image/webp';
	if (ascii(1, 3) === 'PNG') {
		const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
		for (let i = 8; i + 8 <= header.length; i += view.getUint32(i) + 12) {
			const type = ascii(i + 4, 4);
			if (type === 'IDAT') break;
			if (type === 'acTL') return 'image/png';
		}
	}
	return;
}

/** An ordinary still is left on Wabi's upload link. An animation gets a motion-free first
 * frame for paused and reduced-motion views, and replayable bytes for this view only. */
export async function inspectUpload(path: string, signal: AbortSignal) {
	const data = await readAsset(path, signal, true);
	const bytes = new Uint8Array(await data.arrayBuffer());
	const format = motionFormat(bytes);
	if (!format) return;
	const movie = data.slice(0, data.size, format);
	const frame = await createImageBitmap(movie);
	try {
		if (signal.aborted || !frame.width || !frame.height) throw new Error('No frame');
		const canvas = document.createElement('canvas');
		const ratio = Math.min(1, 512 / Math.max(frame.width, frame.height));
		canvas.width = Math.max(1, Math.round(frame.width * ratio));
		canvas.height = Math.max(1, Math.round(frame.height * ratio));
		const ctx = canvas.getContext('2d');
		if (!ctx) throw new Error('No canvas');
		ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
		const still = await new Promise<Blob>((resolve, reject) =>
			canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('No preview'))));
		return { movie, still, animation: format === 'image/webp' ? webpAnimation(bytes) : undefined };
	} finally { frame.close(); }
}
