import { clamp, fbm, mix, noise2, paint, rng } from './kit.js';

// Embers: a bed of split charcoal seen from above. Grey ash on top, the fire still alive in the cracks.
export function draw(ctx, W, H) {
	const random = rng(451), noise = noise2(random), n = 22, m = 14, seed = Array.from({ length: (n + 4) * (m + 4) }, () => [random(), random(), random()]), cell = (i, j) => seed[(j + 2) * (n + 4) + i + 2];
	paint(ctx, W, H, 1.5, (u, v) => {
		const wx = u * n + (fbm(noise, u * 22, v * 14, 3) - 0.5) * 1.5, wy = v * m + (fbm(noise, u * 22 + 40, v * 14, 3) - 0.5) * 1.5, i = Math.floor(wx), j = Math.floor(wy);
		let a = 9, b = 9, tone = 0;
		for (let y = j - 1; y <= j + 1; y++) for (let x = i - 1; x <= i + 1; x++) { const s = seed[clamp(y + 2, 0, m + 3) * (n + 4) + clamp(x + 2, 0, n + 3)], d = Math.hypot(x + s[0] - wx, y + s[1] - wy); if (d < a) { b = a; a = d; tone = s[2]; } else if (d < b) b = d; }
		const edge = b - a, heat = clamp(fbm(noise, u * 5 + 7, v * 4, 3) * 1.7 - 0.62 + v * 0.42), grain = fbm(noise, wx * 5, wy * 9, 3), ash = clamp((grain - 0.42) * 1.5) * clamp(edge * 2) * (0.4 + tone * 0.6);
		const coal = mix([20, 13, 10], [98, 84, 76], ash), crack = Math.exp(-((edge / 0.075) ** 2)), halo = Math.exp(-edge * 5.5);
		const lit = mix(mix(coal, [132, 26, 4], halo * heat * 0.85), [255, 122, 22], crack * heat); return mix(lit, [255, 226, 128], crack ** 3 * clamp(heat * 1.7 - 0.95));
	});
}
