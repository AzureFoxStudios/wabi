import { fbm, glow, gradient, noise1, noise2, paint, rng } from './kit.js';

// Sakura: a cherry in full flower against the last light, the moon already up.
export function draw(ctx, W, H) {
	const random = rng(330), noise = noise2(random);
	ctx.fillStyle = gradient(ctx, 0, 0, 0, H, [[0, '#2b1d3a'], [0.42, '#5d355c'], [0.72, '#a85f78'], [1, '#e0a08f']]); ctx.fillRect(0, 0, W, H);
	glow(ctx, W * 0.83, H * 0.3, 420, '255,226,224', 0.5, 90); ctx.fillStyle = '#f6dcd6'; ctx.beginPath(); ctx.arc(W * 0.83, H * 0.3, 104, 0, 7); ctx.fill();
	paint(ctx, W, H, 6, (x, y) => [236, 170, 184, 150 * Math.max(0, fbm(noise, x * 6, y * 26, 4) - 0.5) * 2 * Math.exp(-(((y - 0.62) / 0.2) ** 2))]);
	for (const [base, amp, color, s] of [[0.86, 130, '#7a4566', 3], [0.94, 110, '#4d2c4c', 8], [1.02, 120, '#2a1a30', 15]]) { const ridge = noise1(rng(s)); ctx.fillStyle = color; ctx.beginPath(); ctx.moveTo(0, H); for (let x = 0; x <= W; x += 6) ctx.lineTo(x, H * base - ridge(x / 330) * amp - ridge(x / 60) * amp * 0.12); ctx.lineTo(W, H); ctx.fill(); }
	const flower = (x, y, r, tilt, back) => {
		ctx.save(); ctx.translate(x, y); ctx.rotate(tilt); ctx.scale(1, 0.72 + random() * 0.28);
		for (let k = 0; k < 5; k++) { ctx.rotate(Math.PI * 0.4); ctx.fillStyle = back ? '#c8809c' : gradient(ctx, 0, 0, 0, -r, [[0, '#f08cae'], [0.45, '#fbc6d6'], [1, '#fff0f3']]); ctx.beginPath(); ctx.moveTo(0, 0); ctx.bezierCurveTo(r * 0.62, -r * 0.3, r * 0.55, -r * 0.95, r * 0.14, -r); ctx.lineTo(0, -r * 0.86); ctx.lineTo(-r * 0.14, -r); ctx.bezierCurveTo(-r * 0.55, -r * 0.95, -r * 0.62, -r * 0.3, 0, 0); ctx.fill(); }
		if (!back) { ctx.fillStyle = '#d2476f'; ctx.beginPath(); ctx.arc(0, 0, r * 0.13, 0, 7); ctx.fill(); ctx.fillStyle = '#ffdf8e'; for (let k = 0; k < 9; k++) { const a = k / 9 * 6.283; ctx.beginPath(); ctx.arc(Math.cos(a) * r * 0.32, Math.sin(a) * r * 0.32, r * 0.05, 0, 7); ctx.fill(); } }
		ctx.restore();
	};
	const spots = [];
	const branch = (x, y, a, w, n) => { for (let i = 0; i < n; i++) { const l = 34 + random() * 16, nx = x + Math.cos(a) * l, ny = y + Math.sin(a) * l; ctx.lineWidth = Math.max(2, w); ctx.strokeStyle = '#241420'; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(nx, ny); ctx.stroke(); x = nx; y = ny; w *= 0.93; a += (random() - 0.5) * 0.42; if (w < 11) for (let k = 0; k < 3; k++) spots.push([x + (random() - 0.5) * 56, y + (random() - 0.5) * 50]); if (random() < 0.4 && n - i > 3) branch(x, y, a + (random() < 0.5 ? -1 : 1) * (0.5 + random() * 0.4), w * 0.62, Math.floor((n - i) * 0.66)); } };
	branch(-30, 90, 0.34, 26, 13); branch(W + 30, 60, 2.72, 28, 16); branch(W + 30, 760, 3.5, 18, 11); branch(-30, 700, -0.42, 15, 9);
	for (const [x, y] of spots) flower(x + 5, y + 6, 12 + random() * 7, random() * 6, true);
	for (const [x, y] of spots) flower(x, y, 13 + random() * 10, random() * 6, false);
	for (let i = 0; i < 90; i++) { ctx.save(); ctx.translate(random() * W, random() * H); ctx.rotate(random() * 6); ctx.fillStyle = `rgba(255,214,224,${0.3 + random() * 0.55})`; ctx.beginPath(); ctx.ellipse(0, 0, 4 + random() * 6, 2.5 + random() * 3, 0, 0, 7); ctx.fill(); ctx.restore(); }
}
