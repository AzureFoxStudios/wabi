/**
 * A server's own logo is shown the way it was uploaded. One exception: plain black (or plain white) ink on
 * nothing can't be seen on a page of the same shade, and a black circle on a dark sign-in page is the first
 * thing a new member doesn't see. Such a picture gets `data-ink`, and base.css turns it where it would vanish.
 * Anything with a colour or a background of its own stays untouched.
 *
 *   <img src={logo} alt="" use:inkLogo />
 */
export type Ink = 'black' | 'white' | '';

const SIDE = 32;

/** What the picture is drawn with, from its pixels (red, green, blue, opacity, one after the other). */
export function inkOf(pixels: ArrayLike<number>): Ink {
	let seen = 0, empty = 0, black = 0, white = 0;
	for (let at = 0; at < pixels.length; at += 4) {
		// The soft edge between ink and nothing says little about either.
		if (pixels[at + 3] < 32) { empty++; continue; }
		if (pixels[at + 3] < 128) continue;
		seen++;
		const high = Math.max(pixels[at], pixels[at + 1], pixels[at + 2]);
		const low = Math.min(pixels[at], pixels[at + 1], pixels[at + 2]);
		if (high < 48) black++;
		else if (low > 216) white++;
	}
	// No hole at all is a picture with a background, and a handful of dots is no logo.
	if (empty < (pixels.length / 4) * 0.1 || seen < 8) return '';
	return black > seen * 0.97 ? 'black' : white > seen * 0.97 ? 'white' : '';
}

/** Reads a copy of the picture, so the one on the page loads as always. A server that doesn't let others read its pictures gets no answer, and nothing changes. */
async function look(address: string): Promise<Ink> {
	const copy = new Image();
	copy.crossOrigin = 'anonymous';
	copy.src = address;
	await copy.decode();
	const paper = document.createElement('canvas');
	paper.width = paper.height = SIDE;
	const draw = paper.getContext('2d', { willReadFrequently: true });
	if (!draw) return '';
	draw.drawImage(copy, 0, 0, SIDE, SIDE);
	return inkOf(draw.getImageData(0, 0, SIDE, SIDE).data);
}

const known = new Map<string, Promise<Ink>>();

export function inkLogo(image: HTMLImageElement) {
	let address = '';
	const read = () => {
		const now = image.currentSrc || image.src;
		if (!now || now === address) return;
		address = now;
		delete image.dataset.ink;
		let answer = known.get(now);
		if (!answer) known.set(now, answer = look(now).catch(() => ''));
		void answer.then((ink) => { if (address === now && ink) image.dataset.ink = ink; });
	};
	if (image.complete && image.naturalWidth) read();
	image.addEventListener('load', read);
	return { destroy: () => image.removeEventListener('load', read) };
}
