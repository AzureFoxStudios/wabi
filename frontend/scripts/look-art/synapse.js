import { fbm, glow, mix, noise2, paint, rng } from './kit.js';

// Synapse: living neurons under a fluorescence microscope, stained cyan, indigo and magenta.
export function draw(ctx, W, H) {
	const random = rng(302), noise = noise2(random);
	paint(ctx, W, H, 5, (x, y) => { const n = fbm(noise, x * 6, y * 5, 4); return mix([4, 7, 18], [20, 36, 84], n * n * 1.5); });
	ctx.lineCap = 'round'; ctx.globalCompositeOperation = 'lighter';
	const grow = (x, y, a, w, color, depth) => { const steps = 9 + Math.floor(random() * 11); for (let i = 0; i < steps; i++) { a += (random() - 0.5) * 0.52; const l = 13 + random() * 9, nx = x + Math.cos(a) * l, ny = y + Math.sin(a) * l; for (const [k, al] of [[5, 0.05], [2.1, 0.18], [0.8, 0.75]]) { ctx.strokeStyle = `rgba(${color},${al})`; ctx.lineWidth = Math.max(0.6, w * k); ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(nx, ny); ctx.stroke(); } x = nx; y = ny; w *= 0.962; if (random() < 0.13) glow(ctx, x, y, 12, color, 0.7); if (depth && random() < 0.1) grow(x, y, a + (random() < 0.5 ? -1 : 1) * (0.5 + random() * 0.6), w * 0.7, color, depth - 1); } glow(ctx, x, y, 20, color, 0.8); };
	const cell = (x, y, r, color, arms) => { for (let i = 0; i < arms; i++) grow(x, y, i / arms * 6.283 + random() * 0.5, r * 0.23, color, 2); glow(ctx, x, y, r * 3, color, 0.5); ctx.fillStyle = `rgba(${color},.6)`; ctx.beginPath(); for (let k = 0; k < 40; k++) { const a = k / 40 * 6.283, q = r * (0.82 + 0.3 * fbm(noise, Math.cos(a) * 2 + x, Math.sin(a) * 2 + y, 2)); ctx.lineTo(x + Math.cos(a) * q, y + Math.sin(a) * q); } ctx.fill(); glow(ctx, x, y, r * 0.7, '240,252,255', 0.6); };
	const C = '46,214,240', I = '104,112,250', M = '226,84,214';
	cell(W * 0.86, H * 0.32, 40, C, 8); cell(W * 0.93, H * 0.78, 34, M, 7); cell(W * 0.075, H * 0.66, 38, I, 8); cell(W * 0.03, H * 0.18, 26, C, 6); cell(W * 0.72, H * 0.94, 26, I, 6); cell(W * 0.45, H * 0.2, 22, M, 5); cell(W * 0.34, H * 0.9, 24, C, 6); cell(W * 0.17, H * 0.98, 20, M, 5);
	ctx.globalCompositeOperation = 'source-over'; ctx.fillStyle = 'rgba(224,244,255,.85)'; ctx.fillRect(W * 0.86, H - 70, 150, 5); ctx.font = '600 19px "DejaVu Sans", sans-serif'; ctx.textAlign = 'center'; ctx.fillText('20 µm', W * 0.86 + 75, H - 38);
}
