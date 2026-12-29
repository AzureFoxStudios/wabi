/**
 * The room a photo in a message takes before it is there, and when it is worth loading.
 *
 * A message says how large its photo is only when the photo has a small copy. That one, and a photo seen
 * before in this window, keeps exactly the room it will need; any other gets a middling box, so that photos far off the screen have a
 * height and are not all loaded at once. The box follows `.inline-image` (styles/components/ml-media.css):
 * at most 420 wide and `--media-h` high, which phones make smaller.
 */
import { isWaiting } from '$lib/fileLinks/uploadLinks';

type Size = { width: number; height: number };
const REMEMBERED = 1000;
const sizes = new Map<string, Size>();
/** The largest a photo gets, and the size to expect of one that was never seen. */
const BOXES = {
	message: { width: '420px, ', height: 'var(--media-h, 320px)', unknown: { width: 240, height: 160 } },
	/** The cover of a post in an announcement room: `.cover` in AnnouncementPost.svelte. */
	cover: { width: '', height: '520px', unknown: { width: 960, height: 540 } }
} as const;
type Box = keyof typeof BOXES;

/** `url` is the plain address, so a renewed link is the same photo. */
function rememberPhotoSize(url: string, image: { naturalWidth: number; naturalHeight: number }): void {
	if (!(image.naturalWidth > 0) || !(image.naturalHeight > 0)) return;
	sizes.delete(url);
	sizes.set(url, { width: image.naturalWidth, height: image.naturalHeight });
	if (sizes.size > REMEMBERED) sizes.delete(sizes.keys().next().value!);
}

/** For a photo whose message says how large it is: the address again, now with its size known. */
export function withPhotoSize(url: string, size: { width?: unknown; height?: unknown } | null | undefined): string {
	const [width, height] = [Number(size?.width), Number(size?.height)];
	if (url && !sizes.has(url) && Number.isFinite(width) && Number.isFinite(height)) rememberPhotoSize(url, { naturalWidth: width, naturalHeight: height });
	return url;
}

/** The styles of the box for this photo; `known` only when it was seen before. */
export function photoBox(url: string, box: Box = 'message'): { width: string; 'aspect-ratio': string; known: boolean } {
	const found = sizes.get(url);
	const { width, height } = found ?? BOXES[box].unknown;
	return {
		width: `min(100%, ${BOXES[box].width}${width}px, calc(${BOXES[box].height} * ${+(width / height).toFixed(4)}))`,
		'aspect-ratio': `${width} / ${height}`,
		known: Boolean(found)
	};
}

/** Keep the room of a photo until it has loaded, or until it is clear that it will not. '' for one whose room is set already. */
export function holdPhotoSpace(image: HTMLImageElement, photo: string | { url: string; box: Box }) {
	let { url, box: kind } = typeof photo === 'string' ? { url: photo, box: 'message' as Box } : photo;
	const free = () => { for (const name of ['width', 'aspect-ratio']) image.style.removeProperty(name); };
	const hold = () => {
		if (!url) return;
		if (image.complete && image.naturalWidth > 0 && !isWaiting(image.src)) { loaded(); return; }
		const box = photoBox(url, kind);
		image.style.setProperty('width', box.width);
		image.style.setProperty('aspect-ratio', box['aspect-ratio']);
	};
	const loaded = () => {
		// The empty picture that stands in while a link is on its way.
		if (!url || isWaiting(image.src)) return;
		rememberPhotoSize(url, image);
		free();
	};
	image.addEventListener('load', loaded);
	image.addEventListener('error', free);
	hold();
	return {
		update(next: string | { url: string; box: Box }) {
			const wanted = typeof next === 'string' ? next : next.url;
			if (wanted === url) return;
			url = wanted;
			hold();
		},
		destroy() {
			image.removeEventListener('load', loaded);
			image.removeEventListener('error', free);
		}
	};
}

/** About two screens of a phone, one and a half of a computer: there before it is scrolled to. */
const NEAR_PX = 1200;

function scrollerOf(node: Element): Element | null {
	for (let at = node.parentElement; at; at = at.parentElement) if (/auto|scroll|overlay/.test(getComputedStyle(at).overflowY)) return at;
	return null;
}

/** Call `reached` once, when the element comes near the visible part of its scroller. */
export function whenNear(node: Element, reached: () => void) {
	if (typeof IntersectionObserver === 'undefined') {
		reached();
		return {};
	}
	// The margin counts only for the scroller itself, not for one inside it.
	const observer = new IntersectionObserver((entries) => {
		if (!entries.some((entry) => entry.isIntersecting)) return;
		observer.disconnect();
		reached();
	}, { root: scrollerOf(node), rootMargin: `${NEAR_PX}px 0px` });
	observer.observe(node);
	return { destroy: () => observer.disconnect() };
}

/**
 * For `<img loading="lazy">` in a room. Browsers differ in how early they load a picture inside a
 * scroller, some only once it shows; this starts it in time everywhere.
 */
export function loadWhenNear(image: HTMLImageElement) {
	return whenNear(image, () => { image.loading = 'eager'; });
}
