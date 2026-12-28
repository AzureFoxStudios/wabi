import { fbm, glow, lerp, noise1, noise2, rng } from './kit.js';

// Grunge: a basement wall after ten years of flyers. Damp plaster, torn paper, spray, photocopy grit.
export const size = [1600, 1000];
export async function draw(ctx, W, H) {
	await document.fonts.load('200px Anton');
	ctx.scale(W / 1920, H / 1200); W = 1920; H = 1200;
	const random = rng(1991), noise = noise2(random);
	const plaster = Object.assign(document.createElement('canvas'), { width: W, height: H }), pc = plaster.getContext('2d');
	const wall = pc.createImageData(W, H);
	for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
		const big = fbm(noise, x / 330, y / 330, 5), small = fbm(noise, x / 26 + 40, y / 26, 3);
		const damp = Math.max(0, fbm(noise, x / 120 + 9, y / 420 + 3, 4) - 0.5) * 90;
		const v = 24 + big * 34 + (small - 0.5) * 22 - damp;
		const i = (y * W + x) * 4;
		wall.data[i] = v * 1.12; wall.data[i + 1] = v; wall.data[i + 2] = v * 0.86; wall.data[i + 3] = 255;
	}
	pc.putImageData(wall, 0, 0); ctx.drawImage(plaster, 0, 0);

	// A torn sheet: a rough outline with a pale fibre edge, then its print.
	const sheet = (x, y, w, h, turn, color, print, seed) => {
		const r = rng(seed), edge = noise1(r);
		const points = [];
		const side = (x0, y0, x1, y1, torn) => { const n = Math.hypot(x1 - x0, y1 - y0) / 7; for (let i = 0; i < n; i++) { const t = i / n, d = (edge(points.length * 0.075) - 0.5) * torn + (edge(points.length * 0.5 + 90) - 0.5) * torn * 0.26 + (r() - 0.5) * 3.4; points.push([lerp(x0, x1, t) + (y1 - y0 ? d : 0), lerp(y0, y1, t) + (x1 - x0 ? d : 0)]); } };
		side(0, 0, w, 0, 10); side(w, 0, w, h, 58); side(w, h, 0, h, 74); side(0, h, 0, 0, 14);
		const outline = (grow) => { ctx.beginPath(); for (const [px, py] of points) ctx.lineTo(w / 2 + (px - w / 2) * grow, h / 2 + (py - h / 2) * grow); ctx.closePath(); };
		ctx.save(); ctx.translate(x, y); ctx.rotate(turn);
		ctx.shadowColor = 'rgba(0,0,0,.7)'; ctx.shadowBlur = 22; ctx.shadowOffsetY = 8;
		outline(1.018); ctx.fillStyle = '#8c8069'; ctx.fill(); ctx.shadowColor = 'transparent';
		outline(1); ctx.fillStyle = color; ctx.fill(); ctx.clip();
		print(w, h, r); ctx.restore();
	};
	const dots = (w, h, step, color, at) => { ctx.fillStyle = color; for (let j = 0; j * step < h; j++) for (let i = 0; i * step < w; i++) { const px = (i + (j % 2) / 2) * step, py = j * step, s = at(px / w, py / h); if (s > 0.06) { ctx.beginPath(); ctx.arc(px, py, step * 0.62 * s, 0, 7); ctx.fill(); } } };
	const bars = (w, y, widths, color, r) => { ctx.fillStyle = color; for (const k of widths) { ctx.fillRect(w * 0.08, y, w * k, 16 + r() * 16); y += 40 + r() * 8; } };

	sheet(-50, 610, 430, 560, -0.07, '#6d6350', (w, h, r) => { dots(w, h, 11, '#1b1713', (u, v) => Math.max(0, 1 - Math.hypot(u - 0.52, v - 0.42) * 2.1)); bars(w, h * 0.74, [0.7, 0.5, 0.62], '#1b1713', r); }, 21);
	sheet(1500, 520, 520, 640, 0.055, '#74331f', (w, h) => { dots(w, h, 13, '#1a0f0a', (u, v) => 0.15 + v * 0.72); ctx.fillStyle = '#978a71'; ctx.font = '250px Anton'; ctx.rotate(-0.05); ctx.fillText('NOI', 34, 300); ctx.fillText('SE!', 34, 580); }, 33);
	sheet(250, 850, 330, 430, 0.09, '#8a6a22', (w, h, r) => { ctx.strokeStyle = '#1c150a'; ctx.lineWidth = 15; for (let i = 1; i < 9; i++) { ctx.beginPath(); ctx.arc(w * 0.5, h * 0.36, i * 27, 0, 7); ctx.stroke(); } bars(w, h * 0.82, [0.8], '#1c150a', r); }, 8);
	sheet(1320, 950, 330, 330, -0.1, '#5f5846', (w, h) => { ctx.fillStyle = '#201b15'; for (let i = -10; i < 22; i++) { ctx.save(); ctx.translate(i * 44, 0); ctx.transform(1, 0, -0.55, 1, 0, 0); ctx.fillRect(0, 0, 20, h); ctx.restore(); } }, 4);
	sheet(1610, -70, 380, 300, -0.04, '#6a604d', (w, h) => dots(w, h, 9, '#17130f', (u, v) => 0.82 - Math.abs(u - 0.5) * 1.1 - v * 0.3), 17);
	sheet(-70, -80, 300, 270, 0.08, '#4c5228', (w, h) => dots(w, h, 12, '#15170b', (u, v) => 0.2 + u * 0.55), 51);

	// Spray paint: a soft core, speckle around it, and drips.
	const spray = (path, color, size) => {
		for (let i = 0; i < path.length - 1; i++) for (let t = 0; t < 1; t += 0.016) {
			const x = lerp(path[i][0], path[i + 1][0], t), y = lerp(path[i][1], path[i + 1][1], t);
			glow(ctx, x, y, size, color, 0.075);
			for (let k = 0; k < 3; k++) { const a = random() * 7, d = size * (0.4 + random() * 0.9); ctx.fillStyle = `rgba(${color},${random() * 0.5})`; ctx.fillRect(x + Math.cos(a) * d, y + Math.sin(a) * d, 1.6, 1.6); }
			if (random() < 0.035) { const len = 40 + random() * 150; ctx.fillStyle = `rgba(${color},.42)`; ctx.fillRect(x, y, 2.6, len); ctx.beginPath(); ctx.arc(x + 1.3, y + len, 3.2, 0, 7); ctx.fill(); }
		}
	};
	spray([[660, 330], [1010, 720]], '196,71,44', 32); spray([[1015, 335], [650, 715]], '196,71,44', 32);
	spray([[1640, 330], [1740, 270], [1850, 350], [1760, 440], [1650, 400], [1640, 330]], '200,190,165', 17);
	spray([[40, 330], [120, 300], [90, 400], [210, 340]], '214,158,36', 16);

	// Scratches, staples, then photocopy grit over everything.
	for (let i = 0; i < 170; i++) { const x = random() * W, y = random() * H, a = random() * 7, l = 20 + random() * 170; ctx.strokeStyle = random() < 0.6 ? `rgba(0,0,0,${0.2 + random() * 0.4})` : `rgba(210,200,175,${random() * 0.2})`; ctx.lineWidth = random() * 1.5; ctx.beginPath(); ctx.moveTo(x, y); ctx.quadraticCurveTo(x + Math.cos(a) * l * 0.5 + 8, y + Math.sin(a) * l * 0.5, x + Math.cos(a) * l, y + Math.sin(a) * l); ctx.stroke(); }
	W = ctx.canvas.width; H = ctx.canvas.height;
	const top = ctx.getImageData(0, 0, W, H);
	for (let i = 0, p = 0; i < top.data.length; i += 4, p++) {
		const x = p % W, y = (p / W) | 0, edge = Math.pow(Math.max(Math.abs(x / W - 0.5), Math.abs(y / H - 0.5)) * 2, 3);
		const g = (random() - 0.5) * 30 - edge * 16 - (random() < 0.004 ? 60 : 0) + (random() < 0.002 ? 50 : 0);
		for (let c = 0; c < 3; c++) top.data[i + c] = Math.max(6, Math.min(152, top.data[i + c] + g));
	}
	ctx.putImageData(top, 0, 0);
}
export const crop = [0, 433, 906, 567];
