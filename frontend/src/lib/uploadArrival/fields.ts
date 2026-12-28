/**
 * Smooth, repeatable maps the arrivals are drawn along: noise, blur, and "which pixel comes when".
 * Everything here is a plain function of numbers, so a picture always arrives the same way.
 */

export const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);
/** 0 below 0, 1 above 1, and a soft start and end between. */
export const smooth = (value: number): number => {
	const t = clamp01(value);
	return t * t * (3 - 2 * t);
};

/** A number in [0, 1) that belongs to a grid point. */
export function hash(x: number, y: number, seed = 0): number {
	let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 1442695041);
	h = Math.imul(h ^ (h >>> 13), 1274126177);
	return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function noiseAt(x: number, y: number, seed: number): number {
	const x0 = Math.floor(x), y0 = Math.floor(y);
	const u = smooth(x - x0), v = smooth(y - y0);
	const top = hash(x0, y0, seed) * (1 - u) + hash(x0 + 1, y0, seed) * u;
	const low = hash(x0, y0 + 1, seed) * (1 - u) + hash(x0 + 1, y0 + 1, seed) * u;
	return top * (1 - v) + low * v;
}

/** Three layers of noise with patches about `size` pixels wide, from -1 to 1. */
function cloud(x: number, y: number, size: number, seed: number): number {
	return ((noiseAt(x / size, y / size, seed) + noiseAt((x * 2.03) / size, (y * 2.03) / size, seed + 7) * 0.5 + noiseAt((x * 4.1) / size, (y * 4.1) / size, seed + 13) * 0.25) / 1.75) * 2 - 1;
}

/** Noise whose own coordinates are pushed about by other noise: tongues and bays instead of blobs. */
export function liquid(x: number, y: number, size: number, seed: number): number {
	return cloud(x + cloud(x, y, size * 1.4, seed + 31) * size * 0.9, y + cloud(x, y, size * 1.4, seed + 57) * size * 0.9, size, seed);
}

/** Enlarges a small map by `step`, with straight lines between its points. */
function enlarge(small: Float32Array, across: number, step: number, width: number, height: number): Float32Array {
	const out = new Float32Array(width * height);
	for (let y = 0; y < height; y++) {
		const j = (y / step) | 0, v = y / step - j;
		for (let x = 0; x < width; x++) {
			const i = (x / step) | 0, u = x / step - i, p = j * across + i;
			const top = small[p] + (small[p + 1] - small[p]) * u;
			const low = small[p + across] + (small[p + across + 1] - small[p + across]) * u;
			out[y * width + x] = top + (low - top) * v;
		}
	}
	return out;
}

/**
 * An order in which pixels come, from any smooth function of the place: afterwards a share `p` of
 * all pixels lies below `p`. A front that follows it has covered as much of the picture as was
 * sent, whatever its shape. Only one point every `step` pixels is worked out.
 */
export function inOrder(width: number, height: number, step: number, at: (x: number, y: number) => number): Float32Array {
	const every = Math.max(1, Math.round(step));
	const across = Math.ceil(width / every) + 2, down = Math.ceil(height / every) + 2;
	const points = new Float32Array(across * down);
	for (let j = 0, i = 0; j < down; j++) for (let k = 0; k < across; k++, i++) points[i] = at(Math.min(k * every, width), Math.min(j * every, height));
	// Points past the edge only help the enlarging; they do not count.
	const inside = Float32Array.from(points.filter((_, i) => i % across < across - 2 && i < across * (down - 2))).sort();
	const rank = (value: number) => {
		let low = 0, high = inside.length;
		while (low < high) { const middle = (low + high) >> 1; if (inside[middle] < value) low = middle + 1; else high = middle; }
		return low / Math.max(1, inside.length - 1);
	};
	for (let i = 0; i < points.length; i++) points[i] = clamp01(rank(points[i]));
	return enlarge(points, across, every, width, height);
}

/** The value that a share `part` of the map lies below. */
export function shareBelow(values: Float32Array, part: number): number {
	const step = Math.max(1, Math.floor(values.length / 3000));
	const some = new Float32Array(Math.ceil(values.length / step));
	for (let i = 0; i < some.length; i++) some[i] = values[i * step];
	some.sort();
	return some[Math.min(some.length - 1, Math.floor(part * some.length))] ?? 0;
}

/** Blurs a map: a running mean twice in each direction, which is close to a soft round blur. */
export function blur(source: Float32Array, width: number, height: number, radius: number): Float32Array {
	const r = Math.max(1, Math.round(radius)), part = 1 / (2 * r + 1);
	const line = (from: Float32Array, to: Float32Array, offset: number, step: number, count: number) => {
		const last = offset + (count - 1) * step, behind = r * step, ahead = (r + 1) * step;
		let sum = from[offset] * (r + 1);
		for (let i = 1; i <= r; i++) sum += from[Math.min(offset + i * step, last)];
		for (let at = offset; at <= last; at += step) {
			to[at] = sum * part;
			sum += from[at + ahead > last ? last : at + ahead] - from[at - behind < offset ? offset : at - behind];
		}
	};
	const across = new Float32Array(source.length), out = new Float32Array(source.length);
	for (let pass = 0; pass < 2; pass++) {
		for (let y = 0; y < height; y++) line(pass ? out : source, across, y * width, 1, width);
		for (let x = 0; x < width; x++) line(across, out, x, width, height);
	}
	return out;
}

/** A strong blur, worked out on a smaller copy. */
export function haze(source: Float32Array, width: number, height: number, radius: number): Float32Array {
	const step = Math.max(1, Math.round(radius / 2));
	const across = Math.ceil(width / step) + 2, down = Math.ceil(height / step) + 2;
	const small = new Float32Array(across * down);
	for (let j = 0, i = 0; j < down; j++) for (let k = 0; k < across; k++, i++) small[i] = source[Math.min(j * step, height - 1) * width + Math.min(k * step, width - 1)];
	return enlarge(blur(small, across, down, radius / step), across, step, width, height);
}
