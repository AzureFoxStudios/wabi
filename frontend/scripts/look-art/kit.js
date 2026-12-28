// Small drawing kit shared by the scenery of the looks. Everything is drawn from a fixed seed, so
// rendering again gives the same picture.
export function rng(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), a | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
export const lerp = (a, b, t) => a + (b - a) * t;

export function gradient(ctx, x0, y0, x1, y1, stops) {
	const g = ctx.createLinearGradient(x0, y0, x1, y1);
	for (const [at, color] of stops) g.addColorStop(at, color);
	return g;
}
export function glow(ctx, x, y, r, color, alpha = 1, inner = 0) {
	const g = ctx.createRadialGradient(x, y, inner, x, y, r);
	g.addColorStop(0, `rgba(${color},${alpha})`);
	g.addColorStop(0.35, `rgba(${color},${alpha * 0.45})`);
	g.addColorStop(1, `rgba(${color},0)`);
	ctx.fillStyle = g;
	ctx.fillRect(x - r, y - r, r * 2, r * 2);
}
/** One-dimensional value noise, smooth, 0..1. */
export function noise1(random) {
	const table = Array.from({ length: 512 }, random);
	return (x) => {
		const i = Math.floor(x), f = x - i, s = f * f * (3 - 2 * f);
		return lerp(table[i & 511], table[(i + 1) & 511], s);
	};
}
export function noise2(random) {
	const n = 256, table = Float32Array.from({ length: n * n }, random);
	const at = (x, y) => table[((y & 255) << 8) | (x & 255)];
	return (x, y) => {
		const i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j;
		const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
		return lerp(lerp(at(i, j), at(i + 1, j), sx), lerp(at(i, j + 1), at(i + 1, j + 1), sx), sy);
	};
}
export function fbm(noise, x, y, octaves = 4) {
	let sum = 0, amp = 0.5, total = 0;
	for (let o = 0; o < octaves; o++) { sum += noise(x, y) * amp; total += amp; amp *= 0.5; x *= 2.03; y *= 2.03; }
	return sum / total;
}
/** Paints every pixel of a smaller canvas with `at(x, y)` (0..1 each, returning [r, g, b, a?]) and lays it over the picture. */
export function paint(ctx, W, H, scale, at, smooth = true) {
	const w = Math.round(W / scale), h = Math.round(H / scale), c = Object.assign(document.createElement('canvas'), { width: w, height: h }), cc = c.getContext('2d'), px = cc.createImageData(w, h);
	for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i += 4) { const [r, g, b, a = 255] = at(x / w, y / h); px.data[i] = r; px.data[i + 1] = g; px.data[i + 2] = b; px.data[i + 3] = a; }
	cc.putImageData(px, 0, 0);
	ctx.imageSmoothingEnabled = smooth; ctx.imageSmoothingQuality = 'high';
	ctx.drawImage(c, 0, 0, W, H);
	ctx.imageSmoothingEnabled = true;
}
/** Lines of equal height through `field(x, y)` (marching squares), for charts and weather maps. */
export function contours(ctx, W, H, step, field, levels, style) {
	const cols = Math.ceil(W / step) + 1, rows = Math.ceil(H / step) + 1, v = Array.from({ length: rows }, (_, j) => Float32Array.from({ length: cols }, (_, i) => field(i * step, j * step)));
	levels.forEach((level, k) => {
		style(k, level); ctx.beginPath();
		for (let j = 0; j < rows - 1; j++) for (let i = 0; i < cols - 1; i++) {
			const a = v[j][i], b = v[j][i + 1], c = v[j + 1][i + 1], d = v[j + 1][i], x = i * step, y = j * step, p = [], cut = (m, n) => (level - m) / (n - m);
			if (a > level !== b > level) p.push([x + step * cut(a, b), y]);
			if (b > level !== c > level) p.push([x + step, y + step * cut(b, c)]);
			if (d > level !== c > level) p.push([x + step * cut(d, c), y + step]);
			if (a > level !== d > level) p.push([x, y + step * cut(a, d)]);
			for (let n = 0; n + 1 < p.length; n += 2) { ctx.moveTo(...p[n]); ctx.lineTo(...p[n + 1]); }
		}
		ctx.stroke();
	});
}
export const mix = (a, b, t) => a.map((v, i) => lerp(v, b[i], t));
export const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
