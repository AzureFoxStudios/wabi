import { clamp, fbm, glow, mix, noise2, paint, rng } from './kit.js';

// Space: a ringed planet in front of a nebula, and the lit edge of the world this ship just left.
export function draw(ctx, W, H) {
	const random = rng(1977), noise = noise2(random);
	paint(ctx, W, H, 2.5, (x, y) => { const q = fbm(noise, x * 4, y * 3, 4), a = fbm(noise, x * 5 + q * 3, y * 4 + q * 2, 5), b = fbm(noise, x * 4 + 30 - q * 2, y * 5, 5), d = clamp(1.25 - Math.abs(y - 0.72 + x * 0.52) * 2.5); return mix(mix(mix([3, 4, 12], [22, 44, 128], clamp(a * 2 - 0.62) * d), [156, 62, 158], clamp(b * 2.7 - 1.3) * d), [86, 158, 206], clamp(a * b * 5 - 1.5) * d * 0.55); });
	for (let i = 0; i < 2600; i++) { const s = random() ** 5 * 3 + 0.5; ctx.fillStyle = `rgba(${random() < 0.2 ? '255,214,180' : '216,228,255'},${0.2 + random() * 0.8})`; ctx.beginPath(); ctx.arc(random() * W, random() * H, s / 1.6, 0, 7); ctx.fill(); }
	for (let i = 0; i < 9; i++) { const x = random() * W, y = random() * H, r = 26 + random() * 40; glow(ctx, x, y, r, '190,214,255', 0.8); ctx.fillStyle = 'rgba(240,246,255,.8)'; ctx.fillRect(x - r * 0.8, y - 0.6, r * 1.6, 1.2); ctx.fillRect(x - 0.6, y - r * 0.8, 1.2, r * 1.6); }
	const px = W * 0.86, py = H * 0.6, r = 172, ring = (from, to) => { ctx.save(); ctx.translate(px, py); ctx.rotate(-0.36); ctx.scale(1, 0.27); for (let k = 0; k < 46; k++) { const t = k / 46; if (t > 0.6 && t < 0.67) continue; ctx.strokeStyle = `rgba(${mix([232, 206, 172], [148, 170, 220], t).map(Math.round)},${0.32 + 0.5 * Math.abs(Math.sin(k * 1.7))})`; ctx.lineWidth = 3.4; ctx.beginPath(); ctx.arc(0, 0, r * (1.34 + t * 0.92), from, to); ctx.stroke(); } ctx.restore(); };
	ring(Math.PI, Math.PI * 2);
	const ball = (x0, y0, rad, colors, lx, ly, bands) => { const c = Object.assign(document.createElement('canvas'), { width: rad * 2, height: rad * 2 }), cc = c.getContext('2d'), img = cc.createImageData(rad * 2, rad * 2); for (let y = 0; y < rad * 2; y++) for (let x = 0; x < rad * 2; x++) { const u = (x - rad) / rad, v = (y - rad) / rad, q = 1 - u * u - v * v; if (q <= 0) continue; const z = Math.sqrt(q), light = clamp(u * lx + v * ly + z * 0.42), t = fbm(noise, u * 2 + 9, (v + u * 0.3) * bands + fbm(noise, u * 4, v * 6, 3) * 1.6, 4), p = mix(mix(colors[0], colors[1], clamp(t * 1.8 - 0.4)), [2, 4, 12], 1 - light ** 0.8), i = (y * rad * 2 + x) * 4; img.data[i] = p[0]; img.data[i + 1] = p[1]; img.data[i + 2] = p[2]; img.data[i + 3] = 255 * clamp(q * rad * 0.5); } cc.putImageData(img, 0, 0); ctx.drawImage(c, x0 - rad, y0 - rad); };
	ball(px, py, r, [[190, 132, 96], [240, 214, 176]], -0.72, -0.52, 9);
	ring(0, Math.PI);
	const ex = -120, ey = H + 330, er = 640; glow(ctx, ex, ey, er + 90, '92,170,255', 0.95, er - 10); ball(ex, ey, er, [[14, 52, 112], [150, 200, 226]], 0.55, -0.66, 5);
	ctx.strokeStyle = 'rgba(190,226,255,.7)'; ctx.lineWidth = 3; ctx.filter = 'blur(2px)'; ctx.beginPath(); ctx.arc(ex, ey, er, -1.5, -0.2); ctx.stroke(); ctx.filter = 'none';
}
