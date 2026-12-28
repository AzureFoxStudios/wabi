import { glow, gradient, rng } from './kit.js';

// Warp Speed: the jump itself. Every star drawn out into a line from one point ahead.
export function draw(ctx, W, H) {
	const random = rng(88), cx = W * 0.5, cy = H * 0.46;
	ctx.fillStyle = '#03060d'; ctx.fillRect(0, 0, W, H); glow(ctx, cx, cy, 1250, '26,64,168', 0.75); glow(ctx, cx, cy, 460, '110,190,255', 0.6);
	ctx.globalCompositeOperation = 'lighter'; ctx.lineCap = 'round';
	for (let i = 0; i < 1500; i++) {
		const a = random() * 6.283, near = random() ** 0.7, from = 70 + near * 1050, length = 30 + near * near * 560 * (0.3 + random()), x0 = cx + Math.cos(a) * from, y0 = cy + Math.sin(a) * from * 0.8, x1 = cx + Math.cos(a) * (from + length), y1 = cy + Math.sin(a) * (from + length) * 0.8;
		const hue = random() < 0.62 ? '120,206,255' : random() < 0.6 ? '86,120,255' : '236,246,255';
		ctx.strokeStyle = gradient(ctx, x0, y0, x1, y1, [[0, `rgba(${hue},0)`], [0.8, `rgba(${hue},${0.16 + random() * 0.6})`], [1, `rgba(${hue},0)`]]); ctx.lineWidth = 0.8 + near * 3.4 * random(); ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
	}
	ctx.globalCompositeOperation = 'source-over';
	for (const r of [330, 520, 780, 1080]) { ctx.strokeStyle = 'rgba(140,214,255,.16)'; ctx.lineWidth = 2; ctx.beginPath(); ctx.ellipse(cx, cy, r, r * 0.8, 0, 0, 7); ctx.stroke(); }
}
