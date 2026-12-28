import { contours, fbm, gradient, noise2, paint, rng } from './kit.js';

// Midnight Blue: a chart of the sea floor, soundings and all, read by the light of a sonar screen.
export function draw(ctx, W, H) {
	const random = rng(11034), noise = noise2(random), depth = (x, y) => fbm(noise, x / 300 + 3, y / 260, 4) + (x / W - 0.5) ** 2 * 0.24;
	paint(ctx, W, H, 4, (x, y) => { const d = depth(x * W, y * H), s = Math.floor(d * 16) / 16; return [2 + s * 12, 16 + s * 70, 32 + s * 118]; });
	contours(ctx, W, H, 8, depth, Array.from({ length: 26 }, (_, i) => 0.2 + i * 0.026), (k) => { ctx.lineWidth = k % 5 ? 1.1 : 2.2; ctx.strokeStyle = `rgba(72,206,238,${k % 5 ? 0.3 : 0.55})`; });
	ctx.strokeStyle = 'rgba(120,220,255,.14)'; ctx.lineWidth = 1;
	for (let x = 0; x <= W; x += 120) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
	for (let y = 0; y <= H; y += 120) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }
	ctx.font = '500 15px "DejaVu Sans Mono", monospace'; ctx.fillStyle = 'rgba(150,226,250,.5)';
	for (let i = 0; i < 90; i++) { const x = random() * W, y = random() * H; ctx.fillText(String(Math.round(900 + depth(x, y) * 7200)), x, y); }
	const sonar = (x, y, r) => {
		for (let i = 1; i <= 5; i++) { ctx.beginPath(); ctx.arc(x, y, r * i / 5, 0, 7); ctx.lineWidth = i === 5 ? 2.4 : 1.2; ctx.strokeStyle = 'rgba(96,232,255,.5)'; ctx.stroke(); }
		for (let i = 0; i < 72; i++) { const a = i / 72 * Math.PI * 2, k = i % 6 ? 1.02 : 1.05; ctx.beginPath(); ctx.moveTo(x + Math.cos(a) * r, y + Math.sin(a) * r); ctx.lineTo(x + Math.cos(a) * r * k, y + Math.sin(a) * r * k); ctx.stroke(); }
		const sweep = ctx.createConicGradient(-1.2, x, y); sweep.addColorStop(0, 'rgba(60,220,255,0)'); sweep.addColorStop(0.24, 'rgba(60,220,255,.42)'); sweep.addColorStop(0.2401, 'rgba(60,220,255,0)'); sweep.addColorStop(1, 'rgba(60,220,255,0)');
		ctx.fillStyle = sweep; ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill();
	};
	sonar(W * 0.87, H * 0.63, 290); sonar(W * 0.03, H * 0.3, 220);
	ctx.fillStyle = gradient(ctx, 0, 0, 0, H, [[0, 'rgba(2,10,22,.1)'], [1, 'rgba(1,5,14,.55)']]); ctx.fillRect(0, 0, W, H);
}
