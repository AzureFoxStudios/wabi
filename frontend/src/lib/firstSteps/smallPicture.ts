/** The server's picture is shown at 64 pixels at most; this is enough for that on any screen. */
const SIDE = 384;

/** A small square copy as a data: address, so that it can wait in the tab. It also leaves behind what a photo says about its place. Throws for a file that is no picture. */
export async function smallPicture(file: Blob): Promise<string> {
	const picture = await createImageBitmap(file);
	try {
		const cut = Math.min(picture.width, picture.height), side = Math.min(SIDE, cut);
		if (!side) throw new Error('empty picture');
		const canvas = document.createElement('canvas');
		canvas.width = canvas.height = side;
		const pen = canvas.getContext('2d');
		if (!pen) throw new Error('no canvas');
		pen.imageSmoothingQuality = 'high';
		pen.drawImage(picture, (picture.width - cut) / 2, (picture.height - cut) / 2, cut, cut, 0, 0, side, side);
		// Safari writes no WebP and gives a PNG instead.
		return canvas.toDataURL('image/webp', 0.9);
	} finally { picture.close(); }
}
