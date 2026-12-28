/**
 * PDF pages as pictures, drawn only when they come near the screen. One book is held open at a
 * time; going back to another one opens it again from the file. Nothing leaves this device.
 */
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { BookError } from './readerEpub';
import type { ImagePage } from './readerWorkspace';

const MAX_PAGES = 3000;
/** The longer side of a drawn page: sharp on a large screen, and one page stays under 20 MB of memory. */
const LONG_SIDE = 2200;

let held: { file: Blob; opened: Promise<PDFDocumentProxy> } | null = null;
let queue: Promise<unknown> = Promise.resolve();

async function start(file: Blob): Promise<PDFDocumentProxy> {
	// The build for older browsers: the newest one throws errors about embedded fonts in browsers as recent as Chrome 145.
	const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
	pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')).default;
	try {
		return await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), enableXfa: false, useWasm: false, useWorkerFetch: false, useSystemFonts: true, maxImageSize: 40_000_000 }).promise;
	} catch (error) {
		throw new BookError((error as Error)?.name === 'PasswordException' ? 'protected' : 'damaged', error);
	}
}

function open(file: Blob): Promise<PDFDocumentProxy> {
	if (held?.file === file) return held.opened;
	closePdf();
	const entry = { file, opened: start(file) };
	held = entry;
	entry.opened.catch(() => { if (held === entry) held = null; });
	return entry.opened;
}

export function closePdf(): void {
	const before = held;
	held = null;
	void before?.opened.then((pdf) => pdf.loadingTask.destroy()).catch(() => {});
}

/** The address of one drawn page; whoever asked revokes it. Pages are drawn one after another. */
function draw(file: Blob, number: number, width: number, height: number, signal: AbortSignal): Promise<string> {
	const work = async () => {
		signal.throwIfAborted();
		const page = await (await open(file)).getPage(number);
		const canvas = document.createElement('canvas');
		canvas.width = width;
		canvas.height = height;
		const viewport = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
		const task = page.render({ canvas, viewport, background: '#ffffff' });
		const stop = () => task.cancel();
		signal.addEventListener('abort', stop, { once: true });
		try {
			await task.promise;
			const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
			signal.throwIfAborted();
			if (!blob) throw new BookError('damaged');
			return URL.createObjectURL(blob);
		} finally {
			signal.removeEventListener('abort', stop);
			page.cleanup();
			canvas.width = canvas.height = 0;
		}
	};
	const result = queue.then(work, work);
	queue = result.catch(() => {});
	return result;
}

async function fingerprint(file: Blob): Promise<string> {
	const bytes = new Uint8Array(await file.arrayBuffer());
	if (globalThis.crypto?.subtle) return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('');
	let hash = 0x811c9dc5;
	for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193);
	return `fast-${(hash >>> 0).toString(16)}-${bytes.length}`;
}

export async function readPdf(file: Blob, name: (page: number) => string): Promise<{ title: string; pages: ImagePage[] }> {
	const pdf = await open(file);
	if (pdf.numPages > MAX_PAGES) throw new BookError('too_large');
	const digest = await fingerprint(file);
	const pages: ImagePage[] = [];
	for (let number = 1; number <= pdf.numPages; number++) {
		const view = (await pdf.getPage(number)).getViewport({ scale: 1 });
		const scale = LONG_SIDE / Math.max(view.width, view.height);
		const width = Math.max(1, Math.round(view.width * scale)), height = Math.max(1, Math.round(view.height * scale));
		pages.push({ url: `pdf:${digest}:${number}`, alt: name(number), width, height, digest: `${digest}-${number}`, draw: (signal) => draw(file, number, width, height, signal) });
	}
	const info = (await pdf.getMetadata().catch(() => null))?.info as { Title?: unknown } | undefined;
	return { title: typeof info?.Title === 'string' ? info.Title.trim() : '', pages };
}
