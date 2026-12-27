import { fbm, glow, gradient, lerp, noise1, noise2, rng } from './kit.js';

// Loy Krathong: the full moon of the twelfth month over a slow river. Lanterns go up, krathong float by.
export function draw(ctx, W, H) {
	const random = rng(12), noise = noise2(random), shore = H * 0.66;
	ctx.fillStyle = gradient(ctx, 0, 0, 0, shore, [[0, '#050a24'], [0.45, '#141a4a'], [0.78, '#3a2a63'], [1, '#8a4a5c']]);
	ctx.fillRect(0, 0, W, shore);
	for (let i = 0; i < 420; i++) { const y = random() * shore * 0.8; ctx.fillStyle = `rgba(255,244,220,${random() * 0.75 * (1 - y / shore)})`; const s = random() * 1.9; ctx.fillRect(random() * W, y, s, s); }

	// Moon with its halo and seas.
	const mx = W * 0.86, my = H * 0.2, mr = 82;
	glow(ctx, mx, my, 470, '255,214,150', 0.36, mr * 0.6);
	ctx.beginPath(); ctx.arc(mx, my, mr, 0, 7); ctx.fillStyle = gradient(ctx, mx - mr, my - mr, mx + mr, my + mr, [[0, '#f8d592'], [1, '#dd9f55']]); ctx.fill();
	ctx.save(); ctx.clip(); for (const [x, y, r] of [[-24, -22, 24], [20, -8, 17], [-8, 26, 28], [36, 30, 13]]) glow(ctx, mx + x, my + y, r * 1.5, '190,150,100', 0.35); ctx.restore();

	// Thin cloud lit from the moon's side.
	const mist = Object.assign(document.createElement('canvas'), { width: W / 4, height: H / 4 }), mc = mist.getContext('2d'), px = mc.createImageData(W / 4, H / 4);
	for (let y = 0; y < H / 4; y++) for (let x = 0; x < W / 4; x++) { const n = fbm(noise, x / 90, y / 16, 5), i = (y * (W / 4) + x) * 4; px.data[i] = 214; px.data[i + 1] = 176; px.data[i + 2] = 196; px.data[i + 3] = Math.max(0, n - 0.54) * 420 * Math.max(0, 1 - Math.abs(y * 4 / shore - 0.55) * 1.9); }
	mc.putImageData(px, 0, 0); ctx.drawImage(mist, 0, 0, W, H);

	// Two lines of hills, then the far bank: palms, trees and stilt houses with lit windows.
	const ridge = (base, amp, color, seed, scale) => { const n = noise1(rng(seed)); ctx.beginPath(); ctx.moveTo(0, shore); for (let x = 0; x <= W; x += 4) ctx.lineTo(x, base - n(x / scale) * amp - n(x / (scale / 5)) * amp * 0.14); ctx.lineTo(W, shore); ctx.fillStyle = color; ctx.fill(); };
	ridge(shore - 24, 150, '#30275c', 3, 260); ridge(shore - 8, 86, '#1c1b45', 9, 150);
	ctx.fillStyle = '#0b0d28';
	{ const n = noise1(rng(27)); ctx.beginPath(); ctx.moveTo(0, shore + 3); for (let x = 0; x <= W; x += 3) ctx.lineTo(x, shore - 8 - n(x / 34) * 32 - n(x / 7) * 9); ctx.lineTo(W, shore + 3); ctx.fill(); }
	const palm = (x, h, lean) => { ctx.strokeStyle = '#0b0d28'; ctx.lineCap = 'round'; ctx.lineWidth = 5; ctx.beginPath(); ctx.moveTo(x, shore); ctx.quadraticCurveTo(x + lean * 0.2, shore - h * 0.6, x + lean, shore - h); ctx.stroke(); for (let k = 0; k < 11; k++) { const a = Math.PI * (k / 10), l = h * (0.3 + 0.1 * Math.sin(a)), dx = -Math.cos(a) * l, up = Math.sin(a) * l * 0.62 + l * 0.14; ctx.lineWidth = 3.4; ctx.beginPath(); ctx.moveTo(x + lean, shore - h); ctx.quadraticCurveTo(x + lean + dx * 0.55, shore - h - up, x + lean + dx * 1.15, shore - h - up * 0.55 + l * 0.5 * Math.abs(Math.cos(a))); ctx.stroke(); } };
	for (const [x, h, l] of [[70, 160, 24], [118, 122, -16], [300, 96, 14], [1560, 128, -20], [1606, 172, 22], [1872, 146, -26], [1010, 84, 12], [700, 74, -10]]) palm(x, h, l);
	const lights = [];
	const house = (x, w) => { const h = w * 0.42, y = shore - 16 - h; ctx.fillStyle = '#0b0d28'; ctx.fillRect(x, y, w, h); for (let k = 0; k <= 4; k++) ctx.fillRect(x + (w - 4) * k / 4, y + h, 4, 20); ctx.beginPath(); ctx.moveTo(x - w * 0.14, y + 3); ctx.quadraticCurveTo(x + w * 0.3, y - h * 0.3, x + w / 2, y - h * 1.12); ctx.quadraticCurveTo(x + w * 0.7, y - h * 0.3, x + w * 1.14, y + 3); ctx.fill(); for (const k of [0.2, 0.62]) { ctx.fillStyle = '#ffc86b'; ctx.fillRect(x + w * k, y + h * 0.28, w * 0.18, h * 0.44); lights.push([x + w * (k + 0.09), 0.5]); glow(ctx, x + w * (k + 0.09), y + h * 0.5, w * 0.6, '255,186,90', 0.4); } };
	house(176, 92); house(1700, 104); house(1240, 70); house(560, 62);

	// The river: the sky upside down, dimmed, then moonlight and lamps broken up by ripples.
	ctx.fillStyle = gradient(ctx, 0, shore, 0, H, [[0, '#5b3a5c'], [0.14, '#2b2558'], [0.5, '#111640'], [1, '#060a22']]); ctx.fillRect(0, shore, W, H - shore);
	const path = (x, spread, color, strength) => { for (let i = 0; i < 460; i++) { const t = Math.pow(random(), 1.3), y = lerp(shore + 2, H, t), w = (14 + t * spread) * (0.3 + random()); ctx.fillStyle = `rgba(${color},${strength * (1 - t * 0.7) * random()})`; ctx.fillRect(x + (random() - 0.5) * (18 + t * spread * 1.1) - w / 2, y, w, 1 + t * 2.4); } };
	path(mx, 210, '255,224,164', 0.55); for (const [x, s] of lights) path(x, 34, '255,186,90', s * 0.6);
	for (let i = 0; i < 620; i++) { const t = random(), y = lerp(shore, H, t); ctx.fillStyle = `rgba(${random() < 0.5 ? '190,170,230' : '3,5,20'},${0.05 + random() * 0.11})`; ctx.fillRect(random() * W, y, 40 + random() * 190 * (0.3 + t), 1 + t * 2); }

	// Lanterns: a paper barrel, brighter towards the flame.
	const lantern = (x, y, s) => { glow(ctx, x, y + s * 0.3, s * 3.4, '255,150,60', 0.36); const g = ctx.createRadialGradient(x, y + s * 0.6, 0, x, y, s * 1.4); g.addColorStop(0, '#fff3bf'); g.addColorStop(0.4, '#ffbf57'); g.addColorStop(1, '#d9602b'); ctx.fillStyle = g; ctx.beginPath(); ctx.moveTo(x - s * 0.46, y + s); ctx.bezierCurveTo(x - s * 0.95, y - s * 0.1, x - s * 0.8, y - s, x, y - s); ctx.bezierCurveTo(x + s * 0.8, y - s, x + s * 0.95, y - s * 0.1, x + s * 0.46, y + s); ctx.closePath(); ctx.fill(); };
	for (const [x, y, s] of [[0.045, 0.34, 25], [0.12, 0.17, 17], [0.165, 0.43, 13], [0.075, 0.5, 9], [0.76, 0.42, 17], [0.93, 0.44, 24], [0.985, 0.13, 14], [0.79, 0.1, 11], [0.33, 0.12, 12], [0.47, 0.3, 10], [0.6, 0.16, 15], [0.4, 0.45, 7], [0.55, 0.5, 6], [0.66, 0.37, 8], [0.22, 0.08, 8], [0.88, 0.53, 8]]) lantern(x * W, y * H, s);

	// A krathong: folded banana-leaf points around a lotus, one candle, three incense sticks.
	const krathong = (x, y, s) => {
		glow(ctx, x, y - s * 0.5, s * 3.2, '255,176,80', 0.5);
		for (let i = 0; i < 90; i++) { const t = random(), w = s * (0.4 + random()) * (1 - t * 0.4); ctx.fillStyle = `rgba(255,190,96,${0.42 * (1 - t) * random()})`; ctx.fillRect(x + (random() - 0.5) * s * 1.5 - w / 2, y + s * 0.42 + t * s * 2.6, w, 2.4); }
		const leaf = (cx, base, w, h, color) => { ctx.fillStyle = color; ctx.beginPath(); ctx.moveTo(cx - w, base); ctx.quadraticCurveTo(cx - w * 0.5, base - h * 0.7, cx, base - h); ctx.quadraticCurveTo(cx + w * 0.5, base - h * 0.7, cx + w, base); ctx.closePath(); ctx.fill(); };
		for (let k = -4; k <= 4; k++) leaf(x + k * s * 0.23, y + s * 0.1, s * 0.17, s * (0.62 - Math.abs(k) * 0.03), '#2d6b34');
		for (let k = -3; k <= 3; k++) leaf(x + k * s * 0.2, y - s * 0.02, s * 0.15, s * (0.66 - Math.abs(k) * 0.07), ['#f08cae', '#f7b1c6'][Math.abs(k) % 2]);
		for (let k = -4.5; k <= 4.5; k++) leaf(x + k * s * 0.23, y + s * 0.34, s * 0.16, s * 0.5, '#4f9a49');
		ctx.fillStyle = '#1d4a26'; ctx.beginPath(); ctx.ellipse(x, y + s * 0.34, s * 1.12, s * 0.17, 0, 0, 7); ctx.fill();
		ctx.strokeStyle = '#c9a0a0'; ctx.lineWidth = Math.max(1, s * 0.03); for (const k of [-0.2, 0.18, 0.27]) { ctx.beginPath(); ctx.moveTo(x + k * s, y - s * 0.3); ctx.lineTo(x + k * s * 1.3, y - s * 1.1); ctx.stroke(); }
		ctx.fillStyle = '#fff0c4'; ctx.fillRect(x - s * 0.045, y - s * 1.02, s * 0.09, s * 0.6);
		glow(ctx, x, y - s * 1.16, s * 0.8, '255,214,130', 0.9); ctx.fillStyle = '#fff6d2'; ctx.beginPath(); ctx.ellipse(x, y - s * 1.17, s * 0.055, s * 0.15, 0, 0, 7); ctx.fill();
	};
	for (const [x, y, s] of [[0.35, 0.72, 15], [0.63, 0.735, 17], [0.2, 0.745, 19], [0.965, 0.76, 22], [0.79, 0.79, 28], [0.095, 0.82, 40], [0.5, 0.84, 32], [0.9, 0.9, 58]]) krathong(x * W, y * H, s);
}
export const crop = [1180, 540, 740, 462];
