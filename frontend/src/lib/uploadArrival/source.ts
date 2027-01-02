/**
 * The picture of a file that is about to go up, read from the file on this device and from nowhere
 * else. The composer takes its own previews back when the message is sent, so nothing here uses
 * them: every file is opened once, copied at the size it is shown, and let go.
 */
import type { Pixels } from './paint';

export interface Opened {
	/** Width divided by height. */
	shape: number;
	/** A copy that fills `width` by `height`, cropped at the edges; null when the browser will not give one. */
	copy(width: number, height: number): Promise<Pixels | null>;
	close(): void;
}

const WAIT_FOR_VIDEO_MS = 1500;

/** Null for a file without a picture, and for one this browser cannot draw. */
export async function openPicture(file: File): Promise<Opened | null> {
	if (!file.type.startsWith('image/') && !file.type.startsWith('video/')) return null;
	const url = URL.createObjectURL(file);
	const opened = await (file.type.startsWith('image/') ? openImage(file, url) : openVideo(url)).catch(() => null);
	if (!opened) URL.revokeObjectURL(url);
	return opened;
}

async function openImage(file: File, url: string): Promise<Opened> {
	const image = new Image();
	await new Promise<void>((resolve, reject) => {
		image.onload = () => resolve();
		image.onerror = () => reject(new Error('not a picture'));
		image.src = url;
	});
	const shape = image.naturalWidth / image.naturalHeight || 1;
	return {
		shape,
		async copy(width, height) {
			const small = await shrunk(file, shape, width, height);
			if (small) {
				const pixels = read(small, small.width, small.height, width, height);
				small.close();
				return pixels;
			}
			if (!(await image.decode().then(() => true, () => false))) return null;
			return read(image, image.naturalWidth || width, image.naturalHeight || height, width, height);
		},
		close() {
			image.removeAttribute('src');
			URL.revokeObjectURL(url);
		}
	};
}

/** Decodes and shrinks a large photo away from the page's own thread, where the browser can. */
async function shrunk(file: File, shape: number, width: number, height: number): Promise<ImageBitmap | null> {
	if (typeof createImageBitmap !== 'function') return null;
	try {
		const bitmap = await createImageBitmap(file, { resizeWidth: Math.ceil(Math.max(width, height * shape)), resizeQuality: 'high' });
		// A photo taken sideways must have been turned upright; a browser that forgets gives another shape.
		if (Math.abs(bitmap.width / bitmap.height / shape - 1) < 0.04) return bitmap;
		bitmap.close();
	} catch {
		/* No resizing here, or a kind of picture (SVG) that only an image element draws. */
	}
	return null;
}

async function openVideo(url: string): Promise<Opened> {
	const video = document.createElement('video');
	video.muted = true;
	video.playsInline = true;
	video.preload = 'auto';
	const close = () => {
		video.removeAttribute('src');
		video.load();
		URL.revokeObjectURL(url);
	};
	try {
		await new Promise<void>((resolve, reject) => {
			const late = setTimeout(() => reject(new Error('no frame')), WAIT_FOR_VIDEO_MS);
			video.onloadeddata = () => { clearTimeout(late); resolve(); };
			video.onerror = () => { clearTimeout(late); reject(new Error('not a video')); };
			video.src = url;
		});
		if (!video.videoWidth || !video.videoHeight) throw new Error('no picture');
	} catch (error) {
		close();
		throw error;
	}
	return {
		shape: video.videoWidth / video.videoHeight,
		copy: async (width, height) => read(video, video.videoWidth, video.videoHeight, width, height),
		close
	};
}

function read(source: CanvasImageSource, fullWidth: number, fullHeight: number, width: number, height: number): Pixels | null {
	const canvas = document.createElement('canvas');
	canvas.width = width;
	canvas.height = height;
	try {
		const context = canvas.getContext('2d', { willReadFrequently: true });
		if (!context) return null;
		const scale = Math.max(width / fullWidth, height / fullHeight);
		context.imageSmoothingQuality = 'high';
		context.drawImage(source, (width - fullWidth * scale) / 2, (height - fullHeight * scale) / 2, fullWidth * scale, fullHeight * scale);
		return context.getImageData(0, 0, width, height);
	} catch {
		return null;
	} finally {
		canvas.width = 0;
	}
}

let honest: boolean | null = null;
/** Some browsers answer with other pixels than were drawn, against tracking. The picture then stays still. */
export function pixelsAreHonest(): boolean {
	if (honest !== null) return honest;
	const canvas = document.createElement('canvas');
	canvas.width = canvas.height = 4;
	const context = canvas.getContext('2d', { willReadFrequently: true });
	if (!context) return (honest = false);
	const wanted = [40, 120, 200];
	context.fillStyle = `rgb(${wanted.join(',')})`;
	context.fillRect(0, 0, 4, 4);
	const { data } = context.getImageData(0, 0, 4, 4);
	honest = data.every((value, i) => Math.abs(value - (wanted[i % 4] ?? 255)) <= 4);
	return honest;
}
