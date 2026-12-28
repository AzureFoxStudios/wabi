import { fbm, glow, gradient, lerp, noise1, noise2, rng } from './kit.js';

// Frutiger Aero: a wide blue sky, soft clouds, light ribbons, two wet green hills, glass bubbles.
export function draw(ctx, W, H) {
	const random = rng(2007);
	ctx.fillStyle = gradient(ctx, 0, 0, 0, H * 0.8, [[0, '#0b6fc4'], [0.32, '#2c9ae8'], [0.66, '#86d0f8'], [1, '#e8f9ff']]);
	ctx.fillRect(0, 0, W, H);

	// Clouds: noise with a soft threshold, denser towards the horizon.
	const cloud = document.createElement('canvas');
	cloud.width = W / 4; cloud.height = H / 4;
	const cc = cloud.getContext('2d');
	const px = cc.createImageData(cloud.width, cloud.height);
	const noise = noise2(random);
	for (let y = 0; y < cloud.height; y++) for (let x = 0; x < cloud.width; x++) {
		const v = y / cloud.height;
		const n = fbm(noise, x / 62, y / 27 + 9, 5);
		const cover = lerp(0.6, 0.45, Math.min(1, v * 1.5));
		const a = Math.min(1, Math.max(0, (n - cover) / 0.16));
		const i = (y * cloud.width + x) * 4;
		const shade = 232 + 23 * Math.min(1, (n - cover) * 6);
		px.data[i] = shade; px.data[i + 1] = Math.min(255, shade + 8); px.data[i + 2] = 255;
		px.data[i + 3] = a * a * 235 * Math.max(0, 1 - Math.pow(v * 1.15, 6));
	}
	cc.putImageData(px, 0, 0);
	ctx.imageSmoothingQuality = 'high';
	ctx.drawImage(cloud, 0, 0, W, H);

	// The sun, top left, and its lens flare across the picture.
	ctx.globalCompositeOperation = 'screen';
	glow(ctx, W * 0.13, H * 0.1, W * 0.42, '255,255,255', 0.95);
	for (const [t, r, c, a] of [[0.24, 60, '160,235,255', 0.3], [0.4, 26, '190,255,190', 0.4], [0.52, 110, '150,220,255', 0.2], [0.7, 44, '255,240,170', 0.32], [0.84, 160, '140,255,210', 0.16]]) {
		const x = lerp(W * 0.13, W * 0.93, t), y = lerp(H * 0.1, H * 0.86, t);
		ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fillStyle = `rgba(${c},${a})`; ctx.fill();
	}
	// Ribbons of light.
	for (let k = 0; k < 7; k++) {
		const base = H * (0.34 + k * 0.035), amp = H * (0.1 - k * 0.007);
		ctx.beginPath();
		for (let x = -20; x <= W + 20; x += 12) ctx.lineTo(x, base + Math.sin(x / W * 4.4 + k * 0.32) * amp - x * 0.09);
		for (let x = W + 20; x >= -20; x -= 12) ctx.lineTo(x, base + 26 + k * 7 + Math.sin(x / W * 4.4 + k * 0.32 + 0.22) * amp - x * 0.09);
		ctx.closePath();
		ctx.fillStyle = gradient(ctx, 0, 0, W, 0, [[0, 'rgba(255,255,255,0)'], [0.45, 'rgba(255,255,255,.16)'], [0.8, 'rgba(200,250,255,.24)'], [1, 'rgba(255,255,255,0)']]);
		ctx.fill();
	}
	ctx.globalCompositeOperation = 'source-over';

	// Hills with a bright rim, then grass blades drawn back to front.
	const hill = (top, stops, rim, seed) => {
		const n = noise1(rng(seed));
		const edge = (x) => top(x / W) * H + n(x / 260) * 10;
		ctx.beginPath(); ctx.moveTo(0, H);
		for (let x = 0; x <= W; x += 6) ctx.lineTo(x, edge(x));
		ctx.lineTo(W, H); ctx.closePath();
		ctx.fillStyle = gradient(ctx, 0, H * 0.66, 0, H, stops); ctx.fill();
		ctx.save(); ctx.clip();
		ctx.strokeStyle = rim; ctx.lineWidth = 26; ctx.filter = 'blur(12px)';
		ctx.beginPath(); for (let x = 0; x <= W; x += 6) ctx.lineTo(x, edge(x) + 6); ctx.stroke();
		ctx.restore();
		return edge;
	};
	hill((t) => 0.8 - 0.1 * Math.sin(t * 2.6 + 0.5), [[0, '#a5e24a'], [0.45, '#5cb829'], [1, '#2f8a14']], 'rgba(240,255,170,.85)', 5);
	const front = hill((t) => 0.93 - 0.14 * Math.pow(t, 1.4) + 0.035 * Math.sin(t * 7), [[0, '#b9ee5c'], [0.4, '#66c62c'], [1, '#2c7d12']], 'rgba(250,255,190,.9)', 11);
	for (let i = 0; i < 5200; i++) {
		const depth = Math.pow(i / 5200, 0.8), x = random() * W;
		const y = lerp(front(x) + 4, H + 34, depth), len = lerp(9, 60, depth) * (0.6 + random() * 0.7), lean = (random() - 0.42) * len * 0.75;
		ctx.beginPath(); ctx.moveTo(x - depth * 1.8, y); ctx.quadraticCurveTo(x, y - len * 0.6, x + lean, y - len); ctx.quadraticCurveTo(x + 1, y - len * 0.5, x + 1 + depth * 2.4, y);
		const l = 32 + random() * 32;
		ctx.fillStyle = `hsla(${92 + random() * 16},${66 + random() * 22}%,${l}%,${0.55 + depth * 0.4})`; ctx.fill();
	}
	// Dew.
	for (let i = 0; i < 90; i++) { const x = random() * W, y = lerp(front(x), H, random()); glow(ctx, x, y, 4 + random() * 7, '255,255,255', 0.9); }

	// Bubbles that hang still; the moving ones are the ambient effect.
	const bubble = (x, y, r) => {
		const g = ctx.createRadialGradient(x - r * 0.3, y - r * 0.35, r * 0.1, x, y, r);
		g.addColorStop(0, 'rgba(255,255,255,.38)'); g.addColorStop(0.62, 'rgba(190,240,255,.1)'); g.addColorStop(0.9, 'rgba(255,255,255,.34)'); g.addColorStop(1, 'rgba(255,255,255,.78)');
		ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill();
		ctx.fillStyle = 'rgba(255,255,255,.85)'; ctx.beginPath(); ctx.ellipse(x - r * 0.36, y - r * 0.46, r * 0.3, r * 0.16, -0.7, 0, 7); ctx.fill();
		glow(ctx, x + r * 0.35, y + r * 0.5, r * 0.4, '190,255,170', 0.55);
	};
	for (const [x, y, r] of [[0.055, 0.56, 46], [0.13, 0.73, 26], [0.03, 0.83, 18], [0.86, 0.3, 58], [0.94, 0.5, 34], [0.8, 0.63, 22], [0.9, 0.73, 15], [0.4, 0.2, 20], [0.62, 0.5, 14]]) bubble(x * W, y * H, r);
}
