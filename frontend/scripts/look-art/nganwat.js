import { glow, gradient, lerp, rng } from './kit.js';

// Ngan Wat, the temple fair: a big wheel, striped tents, strings of bulbs, and rows of colored tubes.
const NEON = ['#ff3d8b', '#ffd426', '#35e68a', '#3fd5ff', '#ff7a2f', '#b46bff'];
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(',');
export function draw(ctx, W, H) {
	const random = rng(2540), ground = H * 0.86;
	ctx.fillStyle = gradient(ctx, 0, 0, 0, H, [[0, '#0d0420'], [0.5, '#2a0c4a'], [0.82, '#6a1a62'], [1, '#2a0a30']]); ctx.fillRect(0, 0, W, H);
	for (const [x, y, r, c, a] of [[0.85, 0.6, 620, '255,61,139', 0.3], [0.1, 0.8, 560, '63,213,255', 0.2], [0.5, 0.95, 720, '255,150,40', 0.26]]) glow(ctx, x * W, y * H, r, c, a);
	for (let i = 0; i < 160; i++) { ctx.fillStyle = `rgba(255,240,220,${random() * 0.5})`; ctx.fillRect(random() * W, random() * H * 0.45, 1.5, 1.5); }

	const bulb = (x, y, r, color, a = 0.8) => { glow(ctx, x, y, r * 5, rgb(color), a * 0.6); ctx.fillStyle = color; ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill(); ctx.fillStyle = 'rgba(255,255,255,.9)'; ctx.beginPath(); ctx.arc(x, y, r * 0.45, 0, 7); ctx.fill(); };
	const wheel = (x, y, r, cars) => {
		ctx.strokeStyle = 'rgba(190,150,230,.55)'; ctx.lineWidth = r * 0.018;
		for (const k of [1, 0.9, 0.5]) { ctx.beginPath(); ctx.arc(x, y, r * k, 0, 7); ctx.stroke(); }
		ctx.lineWidth = r * 0.03; ctx.beginPath(); ctx.moveTo(x - r * 0.52, ground + 20); ctx.lineTo(x, y); ctx.lineTo(x + r * 0.52, ground + 20); ctx.stroke();
		for (let i = 0; i < cars; i++) {
			const a = i / cars * Math.PI * 2 + 0.1, cx = x + Math.cos(a) * r, cy = y + Math.sin(a) * r, c = NEON[i % NEON.length];
			ctx.lineWidth = r * 0.01; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(cx, cy); ctx.stroke();
			for (let k = 2; k < 9; k++) bulb(lerp(x, cx, k / 9), lerp(y, cy, k / 9), r * 0.011, c, 0.55);
			const s = r * 0.085; ctx.fillStyle = c; ctx.beginPath(); ctx.arc(cx, cy + s * 0.5, s, Math.PI, 0); ctx.fill(); ctx.fillStyle = '#1a0a2e'; ctx.fillRect(cx - s * 0.8, cy + s * 0.5, s * 1.6, s * 0.36); ctx.fillStyle = c; ctx.beginPath(); ctx.arc(cx, cy + s * 0.82, s, 0, Math.PI); ctx.fill();
		}
		for (let i = 0; i < cars * 5; i++) { const a = i / (cars * 5) * Math.PI * 2; bulb(x + Math.cos(a) * r * 0.95, y + Math.sin(a) * r * 0.95, r * 0.012, NEON[i % 3], 0.6); }
		glow(ctx, x, y, r * 0.42, '255,160,60', 0.4); bulb(x, y, r * 0.04, '#e8a02c', 0.6);
	};
	wheel(W * 0.855, H * 0.44, 262, 14); wheel(W * 0.33, H * 0.7, 108, 10);

	const tent = (x, w, a, b) => {
		const y = ground - w * 0.3, stripes = 9;
		for (let i = 0; i < stripes; i++) { ctx.fillStyle = i % 2 ? a : b; ctx.beginPath(); ctx.moveTo(x, y - w * 0.36); ctx.lineTo(x - w / 2 + w * i / stripes, y); ctx.lineTo(x - w / 2 + w * (i + 1) / stripes, y); ctx.fill(); ctx.beginPath(); ctx.arc(x - w / 2 + w * (i + 0.5) / stripes, y, w / stripes / 2, 0, Math.PI); ctx.fill(); }
		ctx.fillStyle = gradient(ctx, 0, y, 0, ground + 10, [[0, '#ffb545'], [1, '#7a2a4a']]); ctx.fillRect(x - w * 0.42, y + w * 0.05, w * 0.84, ground - y); ctx.fillStyle = '#2b0d3a'; ctx.fillRect(x - w * 0.46, ground - w * 0.1, w * 0.92, w * 0.14);
		for (let i = 0; i < 9; i++) bulb(x - w * 0.4 + w * 0.8 * i / 8, y + w * 0.075, w * 0.012, '#ffe9a0', 0.8);
	};
	tent(W * 0.045, 230, '#ff3d8b', '#fff1d8'); tent(W * 0.17, 180, '#2bbf78', '#fff1d8'); tent(W * 0.5, 210, '#ff7a2f', '#ffe27a'); tent(W * 0.63, 170, '#3f8bff', '#fff1d8'); tent(W * 0.96, 230, '#ffd426', '#e2365f');
	ctx.fillStyle = gradient(ctx, 0, ground, 0, H, [[0, '#3a1040'], [1, '#12041f']]); ctx.fillRect(0, ground, W, H - ground);
	// People walking past: heads and shoulders only.
	ctx.fillStyle = '#12041f'; for (let i = 0; i < 74; i++) { const x = random() * W, s = 9 + random() * 8, y = ground + 22 + random() * 30; ctx.beginPath(); ctx.arc(x, y - s * 1.9, s * 0.62, 0, 7); ctx.fill(); ctx.beginPath(); ctx.ellipse(x, y, s, s * 1.5, 0, 0, 7); ctx.fill(); ctx.fillRect(x - s, y, s * 2, 60); }
	// Colored tubes stuck in the ground, the way fairs light a road.
	for (let i = 0; i < 38; i++) { const x = lerp(-10, W + 10, i / 37), c = NEON[i % NEON.length], h = 92; ctx.save(); ctx.translate(x, H - 18); ctx.rotate((i % 2 ? 1 : -1) * 0.1); ctx.shadowColor = c; ctx.shadowBlur = 34; ctx.strokeStyle = c; ctx.lineWidth = 9; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(0, -h); ctx.stroke(); ctx.shadowBlur = 0; ctx.strokeStyle = 'rgba(255,255,255,.72)'; ctx.lineWidth = 2.6; ctx.stroke(); ctx.restore(); }
	// Strings of bulbs.
	const string = (x0, y0, x1, y1, sag, n, shift) => { ctx.strokeStyle = 'rgba(20,6,34,.9)'; ctx.lineWidth = 2; ctx.beginPath(); for (let i = 0; i <= n; i++) { const t = i / n; ctx.lineTo(lerp(x0, x1, t), lerp(y0, y1, t) + Math.sin(t * Math.PI) * sag); } ctx.stroke(); for (let i = 1; i < n; i++) { const t = i / n; bulb(lerp(x0, x1, t), lerp(y0, y1, t) + Math.sin(t * Math.PI) * sag + 7, 5.2, NEON[(i + shift) % 5], 0.85); } };
	string(-20, 150, 640, 40, 120, 19, 0); string(560, 30, 1330, 60, 130, 22, 2); string(1240, 50, W + 20, 120, 90, 20, 1); string(-20, 420, 380, 250, 90, 13, 3);
}
export const crop = [1290, 330, 630, 394];
