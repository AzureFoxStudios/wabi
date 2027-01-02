/** Everything that reading and playing one needs. It loads with the first press on play. */
import { fetchUpload } from '$lib/fileLinks/fetchSigned';
import { LONGEST } from './readShader';

export { readShader } from './readShader';
export { ShaderPlayer, type Picture } from './shaderPlayer';
export { ownMesh } from './things';
export { firstLook } from './thingStage';

/** The file's text. What is far too long to be one is not even read to its end. */
export async function shaderText(src: string): Promise<string> {
	const response = await fetchUpload(src);
	if (!response.ok) throw new Error(`shader ${response.status}`);
	const blob = await response.blob();
	// One letter more than what is allowed, so that it is told apart.
	return blob.slice(0, LONGEST * 4 + 4).text();
}

/** A picture of the same post for the graphics card, no bigger than it is of use. */
export async function shaderPicture(src: string, topDown: boolean): Promise<ImageBitmap> {
	const response = await fetchUpload(src);
	if (!response.ok) throw new Error(`picture ${response.status}`);
	const blob = await response.blob(), how = { premultiplyAlpha: 'none', colorSpaceConversion: 'none', imageOrientation: topDown ? 'from-image' : 'flipY' } as const;
	const whole = await createImageBitmap(blob, how), most = Math.max(whole.width, whole.height);
	if (most <= 1024) return whole;
	const small = await createImageBitmap(whole, { resizeWidth: Math.max(1, Math.round(whole.width * 1024 / most)), resizeHeight: Math.max(1, Math.round(whole.height * 1024 / most)), resizeQuality: 'high', premultiplyAlpha: 'none' });
	whole.close();
	return small;
}

/** Any colour of the page, from 0 to 1. */
export function colorParts(color: string): number[] {
	const pen = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })!;
	pen.fillStyle = color;
	pen.fillRect(0, 0, 1, 1);
	return [...pen.getImageData(0, 0, 1, 1).data].slice(0, 3).map((part) => part / 255);
}

/** Files that were too much for this computer. They start by hand only, until the page is opened again. */
export const tooHeavy = new Set<string>();
