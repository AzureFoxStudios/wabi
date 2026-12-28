import { shownUrl } from '../fileLinks/uploadLinkStore';
import { automaticMotion } from './preferences';
import { inspectUpload, localImage } from './images';

// Markdown is sanitized HTML. Its images never mount an EmojiPicture. Listen
// for loads in capture phase, including the signed URL the upload keeper sets.
const pictures = 'img.emoji-inline, img.emote, img.reaction-emoji, img.quick-reaction-emoji, img.emoji-item__img';

export function watchInlineMotion(root: Document) {
	const saved = new WeakMap<HTMLImageElement, { original: string; still: string }>();
	let session: AbortController | undefined;
	function freeze(image: HTMLImageElement) {
		if (!session || !image.complete || !image.naturalWidth || image.src.startsWith('data:')) return;
		const source = image.src;
		const original = localImage(source);
		if (!original) return;
		const guard = session;
		const show = (still: string) => {
			if (guard.signal.aborted || image.src !== source || !image.isConnected) return;
			saved.set(image, { original, still });
			if (still) image.src = still;
			else image.removeAttribute('src'); // retain the shortcode as alt text
		};
		try {
			show(stillFrame(image, image.naturalWidth, image.naturalHeight));
		} catch {
			// The native client can display a server image on a different origin.
			// A canvas cannot read that image. Ask the normal signed reader for
			// the same upload only, never an address supplied in a message.
			image.style.visibility = 'hidden';
			const pending = new AbortController();
			const cancel = () => pending.abort();
			const timer = setTimeout(cancel, 10000);
			guard.signal.addEventListener('abort', cancel, { once: true });
			void inspectUpload(original, pending.signal).then(async result => {
				if (!result || pending.signal.aborted) return;
				const frame = await createImageBitmap(result.still);
				try { show(stillFrame(frame, frame.width, frame.height)); }
				finally { frame.close(); }
			}).catch(() => show('')).finally(() => {
				clearTimeout(timer);
				guard.signal.removeEventListener('abort', cancel);
				image.style.removeProperty('visibility');
			});
		}
	}
	function loaded(event: Event) {
		const image = event.target;
		if (image instanceof HTMLImageElement && image.matches(pictures)) freeze(image);
	}
	const unsubscribe = automaticMotion.subscribe(allow => {
		if (allow && !session) return;
		session?.abort();
		session = allow ? undefined : new AbortController();
		if (session) root.addEventListener('load', loaded, { capture: true, signal: session.signal });
		for (const image of root.querySelectorAll<HTMLImageElement>(pictures)) {
			if (!allow) { freeze(image); continue; }
			const previous = saved.get(image);
			if (previous && previous.still === image.src && localImage(previous.original)) {
				image.src = shownUrl(previous.original);
			}
			saved.delete(image);
		}
	});
	return () => { unsubscribe(); session?.abort(); };
}

function stillFrame(image: HTMLImageElement | ImageBitmap, width: number, height: number) {
	const canvas = document.createElement('canvas');
	const scale = Math.min(1, 96 / Math.max(width, height));
	canvas.width = Math.max(1, Math.round(width * scale));
	canvas.height = Math.max(1, Math.round(height * scale));
	const ctx = canvas.getContext('2d');
	if (!ctx) throw new Error('Missing emote canvas');
	// The canvas API uses the default frame of an animated image.
	ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
	return canvas.toDataURL();
}
