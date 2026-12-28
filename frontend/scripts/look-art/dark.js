import { fbm, glow, mix, noise2, paint, rng } from './kit.js';

// Midnight Violet: a page of a star atlas, engraved in violet, with the Milky Way printed under it.
export function draw(ctx, W, H) {
	const random = rng(1603), noise = noise2(random);
	paint(ctx, W, H, 3, (x, y) => { const band = Math.exp(-(((y - 0.2 - x * 0.55 + fbm(noise, x * 5, y * 5, 3) * 0.24) / 0.17) ** 2)), n = fbm(noise, x * 14, y * 9, 5); return mix(mix([12, 14, 38], [34, 24, 84], y * 0.6 + n * 0.3), [142, 104, 214], band * (0.18 + n * 0.62) * 0.8); });
	for (let i = 0; i < 1500; i++) { ctx.fillStyle = `rgba(236,230,255,${random() ** 2 * 0.8})`; const s = random() * 1.7; ctx.fillRect(random() * W, random() * H, s, s); }
	const ring = (x, y, r, marks, alpha) => {
		ctx.strokeStyle = `rgba(196,176,255,${alpha})`; ctx.lineWidth = 1.2;
		for (const k of [1, 0.955, 0.72, 0.48, 0.24]) { ctx.beginPath(); ctx.arc(x, y, r * k, 0, 7); ctx.stroke(); }
		for (let i = 0; i < marks; i++) { const a = i / marks * Math.PI * 2, big = i % 6 === 0; ctx.beginPath(); ctx.moveTo(x + Math.cos(a) * r, y + Math.sin(a) * r); ctx.lineTo(x + Math.cos(a) * r * (big ? 0.93 : 0.955), y + Math.sin(a) * r * (big ? 0.93 : 0.955)); ctx.stroke(); }
		for (let i = 0; i < 12; i++) { const a = i / 12 * Math.PI * 2; ctx.beginPath(); ctx.moveTo(x + Math.cos(a) * r * 0.24, y + Math.sin(a) * r * 0.24); ctx.lineTo(x + Math.cos(a) * r * 0.955, y + Math.sin(a) * r * 0.955); ctx.stroke(); }
		ctx.beginPath(); ctx.ellipse(x + r * 0.14, y, r * 0.62, r * 0.58, 0.4, 0, 7); ctx.setLineDash([7, 6]); ctx.stroke(); ctx.setLineDash([]);
	};
	ring(W * 0.87, H * 0.44, 460, 144, 0.34); ring(W * 0.04, H * 0.86, 360, 120, 0.3);
	const star = (x, y, r) => { glow(ctx, x, y, r * 6, '190,164,255', 0.5); ctx.fillStyle = '#f4efff'; ctx.beginPath(); for (let i = 0; i < 16; i++) { const q = i % 2 ? r * 0.42 : i % 4 ? r * 1.05 : r * 1.9, a = i / 16 * Math.PI * 2; ctx.lineTo(x + Math.cos(a) * q, y + Math.sin(a) * q); } ctx.fill(); };
	// Figures of nobody's zodiac: a bird, a cup, a hook and a kite.
	const figures = [[1500, 250, [[0, 0], [70, 46], [140, 20], [220, 74], [140, 20], [122, 112], [70, 46]]], [1610, 640, [[0, 0], [22, 84], [104, 104], [142, 26], [104, 104], [94, 186], [40, 214], [150, 210]]], [60, 250, [[0, 0], [58, -40], [118, 4], [96, 82], [30, 104], [96, 82], [150, 146]]], [70, 760, [[0, 0], [74, 60], [30, 148], [-42, 92], [0, 0], [30, 148], [62, 220]]], [760, 180, [[0, 0], [92, 40], [170, -14], [92, 40], [110, 132]]]];
	for (const [x, y, points] of figures) { ctx.strokeStyle = 'rgba(214,198,255,.55)'; ctx.lineWidth = 1.6; ctx.beginPath(); for (const [a, b] of points) ctx.lineTo(x + a, y + b); ctx.stroke(); for (const [a, b] of points) star(x + a, y + b, 2.6 + random() * 3); }
}
