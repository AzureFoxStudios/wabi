import { glow, gradient, rng } from './kit.js';

// Longcat: one very long cat, stretching past the moon, over a candy-colored night.
export function draw(ctx, W, H) {
	const random = rng(9), O = '#2a1140';
	ctx.fillStyle = gradient(ctx, 0, 0, W * 0.3, H, [[0, '#1a0a34'], [0.5, '#4a1a68'], [1, '#c2468e']]); ctx.fillRect(0, 0, W, H);
	const star = (x, y, r, c) => { ctx.fillStyle = c; ctx.beginPath(); for (let i = 0; i < 8; i++) { const a = i / 8 * 6.283, q = i % 2 ? r * 0.36 : r; ctx.lineTo(x + Math.cos(a) * q, y + Math.sin(a) * q); } ctx.fill(); };
	for (let i = 0; i < 90; i++) star(random() * W, random() * H * 0.85, 3 + random() * 11, ['#ffd1ee', '#7af0ff', '#fff2a8'][i % 3]);
	glow(ctx, W * 0.76, H * 0.24, 330, '255,214,240', 0.5, 80); ctx.fillStyle = '#ffe9c4'; ctx.beginPath(); ctx.arc(W * 0.76, H * 0.24, 92, 0, 7); ctx.fill();
	const cloud = (x, y, s, c) => { ctx.fillStyle = c; ctx.beginPath(); for (const [a, b, r] of [[-90, 6, 44], [-40, -26, 58], [24, -34, 66], [84, -4, 50], [0, 14, 60]]) { ctx.moveTo(x + a * s + r * s, y + b * s); ctx.arc(x + a * s, y + b * s, r * s, 0, 7); } ctx.fill(); };
	cloud(180, 250, 1, '#7b3aa0'); cloud(1130, 330, 0.8, '#6b3192'); cloud(620, 900, 1.2, '#b0509c');
	const paw = (x, y, s, a, c) => { ctx.save(); ctx.translate(x, y); ctx.rotate(a); ctx.fillStyle = c; ctx.beginPath(); ctx.ellipse(0, 6 * s, 13 * s, 10 * s, 0, 0, 7); ctx.fill(); for (const [px, py] of [[-13, -7], [-5, -14], [5, -14], [13, -7]]) { ctx.beginPath(); ctx.ellipse(px * s, py * s, 4.6 * s, 6 * s, 0, 0, 7); ctx.fill(); } ctx.restore(); };
	for (let i = 0; i < 15; i++) paw(50 + i * 52 + (i % 2) * 14, 1060 - i * 26 + (i % 2) * 40, 1.25, 1.05, '#ff8fd0');
	// The cat: arms up, a body that does not end, a tail that finds its way round to the other side.
	const x = W * 0.885, w = 74, head = H * 0.3, fur = '#fff6fb', shade = '#f3cfe6'; ctx.lineJoin = ctx.lineCap = 'round';
	const limb = (points, width, color) => { ctx.strokeStyle = color; ctx.lineWidth = width; ctx.beginPath(); ctx.moveTo(...points[0]); ctx.bezierCurveTo(...points[1], ...points[2], ...points[3]); ctx.stroke(); };
	for (const [c, d] of [[O, 14], [fur, 0]]) { for (const s of [-1, 1]) limb([[x + s * 44, head + 150], [x + s * 116, head + 60], [x + s * 92, head - 80], [x + s * 116, head - 196]], 42 + d, c); limb([[x, H + 40], [x - 300, H - 50], [x - 330, H - 330], [x - 200, H - 240]], 36 + d, c); ctx.fillStyle = c; ctx.beginPath(); ctx.roundRect(x - w - d / 2, head + 60, w * 2 + d, H, 70); ctx.fill(); }
	ctx.fillStyle = shade; for (let y = head + 280; y < H; y += 74) for (const s of [-1, 1]) { ctx.beginPath(); ctx.moveTo(x + s * w, y); ctx.quadraticCurveTo(x + s * 30, y + 12, x + s * w, y + 30); ctx.fill(); }
	const face = () => { ctx.beginPath(); ctx.moveTo(x - 98, head + 20); ctx.lineTo(x - 90, head - 92); ctx.lineTo(x - 34, head - 60); ctx.quadraticCurveTo(x, head - 68, x + 34, head - 60); ctx.lineTo(x + 90, head - 92); ctx.lineTo(x + 98, head + 20); ctx.quadraticCurveTo(x + 92, head + 98, x, head + 100); ctx.quadraticCurveTo(x - 92, head + 98, x - 98, head + 20); ctx.closePath(); };
	face(); ctx.fillStyle = fur; ctx.fill(); ctx.strokeStyle = O; ctx.lineWidth = 7; ctx.stroke();
	ctx.fillStyle = '#ff9ccf'; for (const s of [-1, 1]) { ctx.beginPath(); ctx.moveTo(x + s * 80, head - 70); ctx.lineTo(x + s * 48, head - 50); ctx.lineTo(x + s * 84, head - 22); ctx.fill(); ctx.globalAlpha = 0.7; ctx.beginPath(); ctx.ellipse(x + s * 62, head + 48, 17, 10, 0, 0, 7); ctx.fill(); ctx.globalAlpha = 1; }
	ctx.strokeStyle = O; ctx.lineWidth = 6; for (const s of [-1, 1]) { ctx.beginPath(); ctx.arc(x + s * 40, head + 20, 14, Math.PI * 1.1, Math.PI * 1.9); ctx.stroke(); ctx.beginPath(); ctx.arc(x + s * 11, head + 44, 11, 0.1, Math.PI - 0.1); ctx.stroke(); ctx.lineWidth = 3; for (const k of [0, 14]) { ctx.beginPath(); ctx.moveTo(x + s * 82, head + 34 + k); ctx.lineTo(x + s * 122, head + 28 + k * 1.5); ctx.stroke(); } ctx.lineWidth = 6; }
	ctx.fillStyle = '#ff6fb4'; ctx.beginPath(); ctx.ellipse(x, head + 38, 8, 6, 0, 0, 7); ctx.fill();
}
