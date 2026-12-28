/**
 * Low-resolution CPU renderer used when WebGL is unavailable.
 * Each effect shades a coarse pixel grid (ImageData), then the grid is
 * upscaled onto the shared ambient canvas with nearest-neighbor sampling —
 * the chunky pixel look is a natural fit for these shader aesthetics.
 */

export interface CpuCanvas {
	/** CSS px */
	readonly width: number;
	readonly height: number;
	readonly gridW: number;
	readonly gridH: number;
	/** RGBA bytes for gridW * gridH pixels, shaded by the effect. */
	readonly pixels: Uint8ClampedArray;
	/** Upload + upscale the grid onto the shared canvas. */
	blit(dpr: number): void;
	destroy(): void;
}

export function createCpuCanvas(
	canvas: HTMLCanvasElement,
	w: number,
	h: number,
	divisor: number
): CpuCanvas | null {
	const dpr = Math.min(window.devicePixelRatio || 1, 2);
	canvas.width = w * dpr;
	canvas.height = h * dpr;
	const ctx = canvas.getContext('2d');
	if (!ctx) return null;

	const gridW = Math.max(2, Math.round(w / divisor));
	const gridH = Math.max(2, Math.round(h / divisor));
	const off = document.createElement('canvas');
	off.width = gridW;
	off.height = gridH;
	const octx = off.getContext('2d');
	if (!octx) return null;

	const data = octx.createImageData(gridW, gridH);
	return {
		width: w,
		height: h,
		gridW,
		gridH,
		pixels: data.data,
		blit(dpr2: number) {
			octx.putImageData(data, 0, 0);
			ctx.setTransform(dpr2, 0, 0, dpr2, 0, 0);
			ctx.imageSmoothingEnabled = false;
			ctx.clearRect(0, 0, w, h);
			ctx.drawImage(off, 0, 0, gridW, gridH, 0, 0, w, h);
		},
		destroy() {
			// no persistent resources; the grid is discarded with the object
		},
	};
}
