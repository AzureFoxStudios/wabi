import { rng } from './kit.js';

// Riso zine: two inks on cream stock. Every shade is a halftone, and the pink plate sits a little off.
const PINK = '#ff48b0', BLUE = '#3a4fc4', PAPER = '#f6efdf';
export function draw(ctx, W, H) {
	const random = rng(1986);
	ctx.fillStyle = PAPER; ctx.fillRect(0, 0, W, H);
	// Halftone: dots on a turned grid, sized by a tone function 0..1.
	const plate = (color, angle, step, tone) => {
		ctx.globalCompositeOperation = 'multiply'; ctx.fillStyle = color;
		const cos = Math.cos(angle), sin = Math.sin(angle), reach = Math.hypot(W, H) / 2;
		ctx.beginPath();
		for (let v = -reach; v < reach; v += step) for (let u = -reach; u < reach; u += step) {
			const x = W / 2 + u * cos - v * sin, y = H / 2 + u * sin + v * cos;
			if (x < -9 || y < -9 || x > W + 9 || y > H + 9) continue;
			const t = tone(x, y); if (t <= 0.04) continue;
			const r = step * 0.72 * Math.sqrt(Math.min(1, t));
			ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, 7);
		}
		ctx.fill();
	};
	const disc = (x, y, r) => (px, py) => Math.hypot(px - x, py - y) < r ? 1 : 0;
	const sun = disc(1690, 300, 250), moon = disc(130, 940, 330), dot = disc(860, 190, 95);
	// Pink plate.
	plate(PINK, 1.31, 9, (x, y) => Math.max(sun(x, y) * (1 - (y - 50) / 640), moon(x, y) * 0.35, x > 1330 && y > 830 + Math.sin(x / 90) * 40 ? 0.9 * (y - 740) / 460 : 0, dot(x, y) * 0.95));
	ctx.fillStyle = PINK;
	for (let i = 0; i < 7; i++) { ctx.beginPath(); ctx.moveTo(30 + i * 44, 330); ctx.lineTo(56 + i * 44, 378); ctx.lineTo(4 + i * 44, 378); ctx.fill(); }
	// Blue plate, a few pixels out of register.
	ctx.translate(5, -4);
	plate(BLUE, 0.26, 9, (x, y) => Math.max(moon(x - 60, y - 60) * Math.min(1, (x + 80) / 520), disc(1800, 420, 150)(x, y) * 0.6, y < 130 && x > 300 && x < 700 ? 0.28 * (1 - y / 130) : 0));
	ctx.strokeStyle = BLUE; ctx.lineWidth = 9; ctx.lineCap = 'butt';
	for (let k = 0; k < 6; k++) { ctx.beginPath(); for (let x = 1300; x <= W + 30; x += 5) ctx.lineTo(x, 900 + k * 34 + Math.sin(x / 62) * 22); ctx.stroke(); }
	for (let i = 0; i < 24; i++) { ctx.save(); ctx.translate(1690, 300); ctx.rotate(i / 24 * Math.PI * 2); ctx.fillStyle = BLUE; ctx.fillRect(276, -5, 62, 10); ctx.restore(); }
	ctx.lineWidth = 11; ctx.strokeStyle = BLUE;
	for (const [x, y] of [[70, 150], [205, 130], [140, 235]]) { ctx.beginPath(); ctx.moveTo(x - 20, y - 20); ctx.lineTo(x + 20, y + 20); ctx.moveTo(x + 20, y - 20); ctx.lineTo(x - 20, y + 20); ctx.stroke(); }
	ctx.setTransform(1, 0, 0, 1, 0, 0);
	// Uneven ink: tiny specks where the paper shows.
	ctx.globalCompositeOperation = 'source-over'; ctx.fillStyle = PAPER;
	for (let i = 0; i < 16000; i++) { const s = random() * 1.9; ctx.globalAlpha = random(); ctx.fillRect(random() * W, random() * H, s, s); }
	ctx.globalAlpha = 1;
}
export const crop = [1080, 0, 840, 525];
