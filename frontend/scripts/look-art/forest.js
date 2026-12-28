import { fbm, glow, gradient, mix, noise2, paint, rng } from './kit.js';

// Forest: fir trees going back into mist, layer behind layer, before the sun is over the ridge.
export function draw(ctx, W, H) {
	const random = rng(404), noise = noise2(random), rgb = (c) => `rgb(${c.map(Math.round).join()})`;
	ctx.fillStyle = gradient(ctx, 0, 0, 0, H, [[0, '#1c4a39'], [0.4, '#4f8a68'], [0.62, '#8fbf95'], [1, '#1a3a26']]); ctx.fillRect(0, 0, W, H);
	glow(ctx, W * 0.84, H * 0.2, 620, '226,246,190', 0.72);
	const fir = (x, base, h, color) => {
		ctx.fillStyle = color; ctx.beginPath(); ctx.moveTo(x, base - h);
		const tiers = 9 + Math.floor(h / 60), side = (s) => { const out = []; for (let i = 1; i <= tiers; i++) { const t = i / tiers, w = h * 0.2 * t * (0.86 + random() * 0.28); out.push([x + s * w, base - h * (1 - t) + h * 0.018], [x + s * w * 0.5, base - h * (1 - t) - h * 0.012]); } return out; };
		for (const p of side(1)) ctx.lineTo(...p); ctx.lineTo(x + h * 0.012, base + 40); ctx.lineTo(x - h * 0.012, base + 40); for (const p of side(-1).reverse()) ctx.lineTo(...p); ctx.fill();
	};
	const far = [116, 164, 128], near = [5, 18, 10], layers = 6;
	for (let l = 0; l < layers; l++) {
		const t = l / (layers - 1), color = rgb(mix(far, near, t ** 0.72)), base = H * (0.5 + t * 0.52), size = 120 + t * t * 520 + t * 120, gap = size * 0.2;
		ctx.fillStyle = color; ctx.beginPath(); ctx.moveTo(0, H); for (let x = 0; x <= W; x += 10) ctx.lineTo(x, base - fbm(noise, x / 260 + l * 9, l * 4, 3) * 90); ctx.lineTo(W, H); ctx.fill();
		for (let x = -gap; x < W + gap; x += gap * (0.6 + random() * 0.9)) { const clear = l > 3 && x > W * 0.24 && x < W * 0.7; fir(x, base - fbm(noise, x / 260 + l * 9, l * 4, 3) * 90 + 14, size * (0.55 + random() * 0.6) * (clear ? 0.5 : 1), color); }
		if (l < layers - 1) paint(ctx, W, H, 6, (x, y) => { const n = fbm(noise, x * 7 + l * 5, y * 16, 4), d = Math.exp(-(((y - base / H - 0.02) / 0.085) ** 2)); return [198, 230, 200, 255 * d * n * (0.62 - t * 0.5)]; });
	}
	ctx.fillStyle = gradient(ctx, 0, H * 0.7, 0, H, [[0, 'rgba(4,14,8,0)'], [1, 'rgba(4,14,8,.7)']]); ctx.fillRect(0, 0, W, H);
}
