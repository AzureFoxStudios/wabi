import { boardStore } from './boardStore';

/**
 * Goes up when a picture the board was waiting for has loaded (an image, a formula). A layer drawn
 * before then holds the dashed box or the plain text, so the count is part of its cache key.
 */
let epoch = 0;

export function getPictureEpoch(): number {
	return epoch;
}

export function pictureLoaded(): void {
	epoch += 1;
	boardStore.repaint();
}
