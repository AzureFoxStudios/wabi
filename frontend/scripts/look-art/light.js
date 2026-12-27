import { fbm, gradient, noise2, paint, rng } from './kit.js';

// Daylight: late morning through a window onto paper, with the shadow of a branch moving across it.
export function draw(ctx, W, H) {
	const random = rng(71), noise = noise2(random);
	paint(ctx, W, H, 2, (x, y) => { const n = fbm(noise, x * 160, y * 100, 3) * 9 + fbm(noise, x * 9, y * 6, 3) * 10; return [236 + n, 224 + n, 197 + n]; });
	// Four panes of sun, leaning with the hour, each a little softer than the last.
	const pane = (x, y, w, h) => { ctx.save(); ctx.transform(1, 0.16, -0.42, 1, x, y); ctx.filter = 'blur(5px)'; ctx.fillStyle = gradient(ctx, 0, 0, w, h, [[0, 'rgba(255,253,244,.95)'], [1, 'rgba(255,246,222,.72)']]); ctx.fillRect(0, 0, w, h); ctx.restore(); };
	for (const [ox, oy, s] of [[330, -120, 1], [1720, 60, 1.15], [1010, 640, 0.9]]) for (let i = 0; i < 2; i++) for (let j = 0; j < 3; j++) pane(ox + i * 235 * s - j * 116 * s, oy + j * 272 * s + i * 38 * s, 210 * s, 250 * s);
	// Leaves in two depths: far ones blurred and pale, near ones firm.
	const leaf = (x, y, l, a) => { ctx.save(); ctx.translate(x, y); ctx.rotate(a); ctx.beginPath(); ctx.moveTo(0, 0); ctx.quadraticCurveTo(l * 0.5, -l * 0.3, l, 0); ctx.quadraticCurveTo(l * 0.5, l * 0.3, 0, 0); ctx.fill(); ctx.restore(); };
	const branch = (x, y, a, n, l) => { for (let i = 0; i < n; i++) { const nx = x + Math.cos(a) * l, ny = y + Math.sin(a) * l; ctx.lineWidth = Math.max(1.5, (n - i) * 0.55); ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(nx, ny); ctx.stroke(); for (const s of [-1, 1]) leaf(nx, ny, l * (1.5 + random()), a + s * (0.5 + random() * 0.6)); x = nx; y = ny; a += (random() - 0.5) * 0.3 + 0.03; } };
	for (const [blur, alpha, set] of [[11, 0.2, [[-40, 150, 0.35, 15, 34], [W + 30, 300, 2.7, 17, 36], [W * 0.62, -30, 1.3, 12, 34], [W + 20, 980, 3.5, 14, 36]]], [4, 0.24, [[-30, 640, -0.25, 14, 28], [W + 20, 90, 2.45, 18, 30], [-20, 1010, -0.6, 12, 30], [W + 40, 720, 3.3, 14, 30]]]]) {
		ctx.filter = `blur(${blur}px)`; ctx.fillStyle = ctx.strokeStyle = `rgba(116,92,52,${alpha})`; ctx.lineCap = 'round';
		for (const b of set) branch(...b);
	}
	ctx.filter = 'none';
}
