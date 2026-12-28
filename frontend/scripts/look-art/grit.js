import { fbm, noise2, rng } from './kit.js';
// The worn-ink mask for Grunge titles: opaque, with specks and scuffs knocked out. Tiles.
export const size = [512, 256];
export function draw(ctx, W, H) {
	const random = rng(77), noise = noise2(random), px = ctx.createImageData(W, H);
	for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
		const u = Math.min(x, W - x), v = Math.min(y, H - y);
		const worn = fbm(noise, u / 30, v / 30, 3), speck = fbm(noise, u / 2.4 + 70, v / 2.4, 2);
		const i = (y * W + x) * 4; px.data[i + 3] = worn > 0.52 && speck > 0.62 - (worn - 0.52) * 0.9 ? 40 : 255;
	}
	ctx.putImageData(px, 0, 0);
}
