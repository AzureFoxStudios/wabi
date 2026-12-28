import { fbm, glow, mix, noise2, paint, rng } from './kit.js';

// Diamonds: brilliants on blue velvet under a jeweller's lamp. Every facet catches its own light.
export function draw(ctx, W, H) {
	const random = rng(58), noise = noise2(random);
	paint(ctx, W, H, 3, (x, y) => { const f = fbm(noise, x * 1.6 + 3, y * 1.1 + 3, 2), g = f * f * (3 - 2 * f), fold = 0.5 + 0.5 * Math.sin((x * 1.5 - y * 0.9 + g * 1.5) * 8.5), nap = fbm(noise, x * 260, y * 160, 2) * 0.09; return mix([7, 14, 32], [38, 72, 138], fold ** 3 * 0.8 + nap); });
	const cut = (cx, cy, R, turn) => {
		glow(ctx, cx, cy + R * 0.2, R * 1.9, '70,150,240', 0.5);
		const at = (r, a) => [cx + Math.cos(a + turn) * r, cy + Math.sin(a + turn) * r], n = 8, s = Math.PI / n;
		const facet = (points) => { const mx = points.reduce((q, p) => q + p[0], 0) / points.length, my = points.reduce((q, p) => q + p[1], 0) / points.length, lamp = 0.5 + 0.5 * Math.cos(Math.atan2(my - cy, mx - cx) * 3 + 2.1), v = Math.min(1, lamp * 0.45 + random() * 0.62); ctx.fillStyle = `rgb(${mix(mix([26, 66, 128], [128, 208, 250], v), [252, 254, 255], Math.max(0, v - 0.7) * 3).map(Math.round)})`; ctx.strokeStyle = 'rgba(232,248,255,.75)'; ctx.lineWidth = Math.max(0.8, R / 150); ctx.beginPath(); points.forEach((p) => ctx.lineTo(...p)); ctx.closePath(); ctx.fill(); ctx.stroke(); };
		for (let i = 0; i < n; i++) { const a = i * 2 * s; facet([at(R, a - s), at(R, a - s / 2), at(R * 0.76, a - s / 1.0)]); facet([at(R * 0.76, a - s), at(R, a - s / 2), at(R, a), at(R * 0.62, a)]); facet([at(R * 0.76, a + s), at(R, a + s / 2), at(R, a), at(R * 0.62, a)]); facet([at(R, a + s), at(R, a + s / 2), at(R * 0.76, a + s)]); facet([at(R * 0.62, a), at(R * 0.76, a + s), at(R * 0.62, a + 2 * s), at(R * 0.5, a + s)]); facet([at(R * 0.5, a - s), at(R * 0.62, a), at(R * 0.5, a + s)]); }
		for (let i = 0; i < n; i++) facet([at(R * 0.5, i * 2 * s - s), at(R * 0.5, i * 2 * s + s), [cx, cy]]);
	};
	const spark = (x, y, r) => { glow(ctx, x, y, r * 0.8, '220,244,255', 0.9); ctx.fillStyle = '#ffffff'; for (const [a, l] of [[0, 1], [Math.PI / 2, 1], [Math.PI / 4, 0.42], [-Math.PI / 4, 0.42]]) { ctx.save(); ctx.translate(x, y); ctx.rotate(a); ctx.beginPath(); ctx.moveTo(-r * l, 0); ctx.quadraticCurveTo(0, -r * 0.05, r * l, 0); ctx.quadraticCurveTo(0, r * 0.05, -r * l, 0); ctx.fill(); ctx.restore(); } };
	cut(W * 0.875, H * 0.62, 235, 0.2); cut(W * 0.07, H * 0.84, 150, 0.5); cut(W * 0.8, H * 0.16, 74, 0.9); cut(W * 0.14, H * 0.56, 52, 0.1); cut(W * 0.96, H * 0.27, 46, 0.4); cut(W * 0.5, H * 0.96, 96, 0.3); cut(W * 0.02, H * 0.3, 62, 0.7);
	for (const [x, y, r] of [[0.84, 0.5, 120], [0.95, 0.74, 80], [0.04, 0.78, 90], [0.145, 0.54, 52], [0.8, 0.14, 60], [0.7, 0.8, 34], [0.22, 0.2, 30]]) spark(W * x, H * y, r);
}
