import { clamp, fbm, mix, noise2, paint, rng } from './kit.js';

// Joker: red and blue paint stirred into the dark, in big square pixels. What stays when the moving one is off.
export function draw(ctx, W, H) {
	const noise = noise2(rng(52));
	paint(ctx, W, H, 8, (x, y) => { const u = (x - 0.5) * 3.2, v = (y - 0.5) * 2, r = Math.hypot(u, v), a = 3.1 / (r + 0.7), px = u * Math.cos(a) - v * Math.sin(a), py = u * Math.sin(a) + v * Math.cos(a), q = fbm(noise, px * 2 + 9, py * 2 + 9, 3), n = fbm(noise, px * 1.7 + q * 4.2, py * 1.7 + q * 3.4, 3), k = Math.round(clamp((n - 0.24) * 1.95) * 9) / 9; return k < 0.45 ? mix([222, 68, 59], [18, 32, 34], clamp(k / 0.45) ** 1.3) : mix([18, 32, 34], [0, 107, 180], clamp((k - 0.45) / 0.55) ** 0.8); }, false);
}
