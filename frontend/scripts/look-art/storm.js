import { clamp, contours, fbm, glow, mix, noise2, paint, rng } from './kit.js';

// Storm: the forecaster's chart laid over the weather it describes. Isobars, two fronts, one strike.
export function draw(ctx, W, H) {
	const random = rng(985), noise = noise2(random);
	paint(ctx, W, H, 2.5, (x, y) => { const q = fbm(noise, x * 3, y * 4, 4), n = fbm(noise, x * 5 + q * 2.4, y * 8 + q * 1.4, 6), t = clamp((n - 0.3) * 2.1); return mix([20, 24, 36], [142, 152, 176], t * t * (1.02 - y * 0.55)); });
	const strike = (x, y, a, l, w) => { let px = x, py = y; ctx.lineCap = 'round'; for (let i = 0; i < l; i++) { const nx = px + Math.cos(a) * 26 + (random() - 0.5) * 34, ny = py + Math.sin(a) * 30; for (const [k, c] of [[w * 5, 'rgba(150,164,255,.12)'], [w * 2.2, 'rgba(190,200,255,.4)'], [w, '#f2f4ff']]) { ctx.strokeStyle = c; ctx.lineWidth = k; ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(nx, ny); ctx.stroke(); } if (random() < 0.2 && w > 1.5) strike(nx, ny, a + (random() - 0.5) * 1.6, l * 0.4, w * 0.5); px = nx; py = ny; } };
	glow(ctx, W * 0.9, H * 0.42, 560, '150,162,255', 0.42); strike(W * 0.9, H * 0.12, 1.66, 17, 3);
	const centers = [[W * 0.8, H * 0.76, -1], [W * 0.08, H * 0.36, 1], [W * 0.45, H * 1.05, 0.7]], pressure = (x, y) => centers.reduce((sum, [cx, cy, s]) => sum + s * Math.exp(-(((x - cx) / 560) ** 2 + ((y - cy) / 430) ** 2)), 0) + fbm(noise, x / 620, y / 520, 2) * 0.36;
	contours(ctx, W, H, 8, pressure, Array.from({ length: 22 }, (_, i) => -0.86 + i * 0.095), (k) => { ctx.lineWidth = k % 4 ? 1.5 : 2.6; ctx.strokeStyle = `rgba(224,230,246,${k % 4 ? 0.34 : 0.55})`; });
	ctx.font = '700 62px "DejaVu Sans", sans-serif'; ctx.textAlign = 'center'; ctx.fillStyle = 'rgba(238,120,120,.72)'; ctx.fillText('L', W * 0.8, H * 0.78); ctx.fillStyle = 'rgba(146,164,255,.85)'; ctx.fillText('H', W * 0.08, H * 0.385);
	const front = (p, color, warm) => { const at = (t) => [0, 1].map((k) => (1 - t) ** 3 * p[0][k] + 3 * (1 - t) ** 2 * t * p[1][k] + 3 * (1 - t) * t * t * p[2][k] + t ** 3 * p[3][k]); ctx.strokeStyle = ctx.fillStyle = color; ctx.lineWidth = 6; ctx.beginPath(); for (let t = 0; t <= 1.001; t += 0.01) ctx.lineTo(...at(t)); ctx.stroke(); for (let i = 1; i < 14; i++) { const t = i / 14, [x, y] = at(t), [x1, y1] = at(t + 0.01), a = Math.atan2(y1 - y, x1 - x); ctx.save(); ctx.translate(x, y); ctx.rotate(a); ctx.beginPath(); if (warm) ctx.arc(0, 0, 17, Math.PI, 0); else { ctx.moveTo(-17, 0); ctx.lineTo(17, 0); ctx.lineTo(0, -28); } ctx.fill(); ctx.restore(); } };
	front([[W * 0.8, H * 0.7], [W * 0.68, H * 0.5], [W * 0.88, H * 0.24], [W * 1.02, H * 0.02]], 'rgba(120,138,255,.85)', false); front([[W * -0.02, H * 0.98], [W * 0.1, H * 0.84], [W * 0.14, H * 0.66], [W * 0.3, H * 0.6]], 'rgba(240,122,122,.62)', true);
}
