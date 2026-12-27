/**
 * How a picture arrives: picture + share sent + kind -> pixels. Pure functions on plain arrays, so
 * they need no graphics card, always give the same result, and can be tested without a browser.
 *
 * What every kind keeps to (paint.test.ts):
 * - nothing sent: no color at all;
 * - everything sent: the picture itself, byte for byte;
 * - more sent never shows less color. There is no clock in here: the picture moves when bytes do.
 */
import type { PictureKind } from './kinds';
import { blur, clamp01, hash, haze, inOrder, liquid, shareBelow, smooth } from './fields';

export interface Pixels {
	width: number;
	height: number;
	/** RGBA, as a canvas gives it. */
	data: Uint8ClampedArray;
}
/** Writes the picture as it looks with `share` (0..1) of it sent. */
export type Painter = (out: Uint8ClampedArray, share: number) => void;

/** Screen sizes in here (dots, blocks, edges) are meant for a tile this high. */
export const DRAWN_FOR = 136;

/** Getting ready takes a few milliseconds in all; it stops after each of them, so it can be spread out. */
export type Steps = Generator<void, Painter, void>;

/**
 * Gets a picture ready to be drawn many times. `grain` is how many of its pixels make up one pixel
 * of the design, so that dots and edges look the same on every screen.
 */
export function* prepare(kind: PictureKind, picture: Pixels, grain = picture.height / DRAWN_FOR): Steps {
	const paint = yield* PAINTERS[kind](picture, Math.max(0.5, grain));
	return (out, share) => {
		if (share >= 1) out.set(picture.data);
		else paint(out, clamp01(share));
	};
}
/** The same in one go. */
export function painter(kind: PictureKind, picture: Pixels, grain?: number): Painter {
	const steps = prepare(kind, picture, grain);
	for (;;) { const step = steps.next(); if (step.done) return step.value; }
}

const PAINTERS: Record<PictureKind, (picture: Pixels, grain: number) => Steps> = { flood, dots, ink, darkroom, mosaic };

function lightness({ data, width, height }: Pixels): Float32Array {
	const out = new Float32Array(width * height);
	for (let i = 0, p = 0; i < out.length; i++, p += 4) out[i] = data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114;
	return out;
}
/** Paper that is not quite even, as a map of small differences. */
function grainOf(width: number, height: number, strength: number, seed: number): Float32Array {
	const out = new Float32Array(width * height);
	for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i++) out[i] = (hash(x, y, seed) - 0.5) * strength;
	return out;
}
/** Left to right, with long tongues and a little small unevenness. */
const tide = (width: number, height: number, grain: number, seed: number) =>
	inOrder(width, height, 4 * grain, (x, y) => x + (height - y) * 0.22 + liquid(x, y, 46 * grain, seed) * 40 * grain);

// ---------------------------------------------------------------- color flood

/** Soft black and white; color runs through it like water over a table, light on its rim. */
function* flood(picture: Pixels, grain: number): Steps {
	const { width, height, data } = picture;
	const light = lightness(picture);
	yield;
	const when = tide(width, height, grain, 3);
	const shore = (15 * grain) / width, rim = (1.9 * grain) / width;
	return (out, share) => {
		// The front is where the bytes are; only at the very end does it run out past the edge.
		const front = share + (shore + rim * 3) * smooth((share - 0.94) / 0.06);
		const shine = 40 * Math.min(1, share * 14) * Math.min(1, (1 - share) * 9);
		for (let i = 0, p = 0; i < light.length; i++, p += 4) {
			const past = front - when[i];
			const color = smooth(past / shore);
			const gray = 20 + light[i] * 0.86;
			let r = gray + (data[p] - gray) * color, g = gray + (data[p + 1] - gray) * color, b = gray + (data[p + 2] - gray) * color;
			const near = (past - rim) / (past < rim ? rim : rim * 3.2);
			if (near > -3 && near < 3) {
				// The same light on all three, and only as much as there is room for: it never washes color out.
				const glow = Math.min(255 - Math.max(r, g, b), shine * Math.exp(-near * near));
				r += glow; g += glow; b += glow;
			}
			out[p] = r; out[p + 1] = g; out[p + 2] = b; out[p + 3] = data[p + 3];
		}
	};
}

// ---------------------------------------------------------------- dots

const BAYER = [0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21];
const bayer = (x: number, y: number) => (BAYER[(y & 7) * 8 + (x & 7)] + 0.5) / 64;

/** Black or white dots, then finer ones, then the gray picture, then color; each step sets in dot by dot. */
function* dots(picture: Pixels, grain: number): Steps {
	const { width, height, data } = picture;
	const light = lightness(picture);
	const fine = Math.max(1, Math.round(1.5 * grain)), coarse = Math.max(fine + 1, Math.round(3 * grain));
	const low = shareBelow(light, 0.03), high = Math.max(low + 40, shareBelow(light, 0.97));
	yield;
	const order = tide(width, height, grain, 11);
	yield;
	const big = new Uint8ClampedArray(light.length), small = new Uint8ClampedArray(light.length);
	const turn = new Float32Array(light.length);
	const cells = (size: number, dot: Uint8ClampedArray) => {
		for (let y = 0; y < height; y += size) for (let x = 0; x < width; x += size) {
			const right = Math.min(width, x + size), end = Math.min(height, y + size);
			let sum = 0;
			for (let v = y; v < end; v++) for (let u = x; u < right; u++) sum += light[v * width + u];
			const tone = clamp01((sum / ((end - y) * (right - x)) - low) / (high - low));
			const shade = Math.pow(tone, 1.1) * 0.94 + 0.03 > bayer(x / size, y / size) ? 236 : 26;
			for (let v = y; v < end; v++) for (let u = x; u < right; u++) dot[v * width + u] = shade;
		}
	};
	cells(coarse, big);
	yield;
	cells(fine, small);
	yield;
	for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i++) turn[i] = order[i] * 0.42 + bayer((x / coarse) | 0, (y / coarse) | 0) * 0.2;
	return (out, share) => {
		for (let i = 0, p = 0; i < light.length; i++, p += 4) {
			const past = share - turn[i] * 0.92;
			let gray = past < 0.02 ? big[i] : small[i];
			const drawn = smooth((past - 0.16) / 0.07);
			gray += (light[i] - gray) * drawn;
			const color = smooth((past - 0.27) / 0.12);
			out[p] = gray + (data[p] - gray) * color;
			out[p + 1] = gray + (data[p + 1] - gray) * color;
			out[p + 2] = gray + (data[p + 2] - gray) * color;
			out[p + 3] = data[p + 3];
		}
	};
}

// ---------------------------------------------------------------- ink

/** Brush lines on paper, a gray wash over them, then color bleeding out through the wet paper. */
function* ink(picture: Pixels, grain: number): Steps {
	const { width, height, data } = picture;
	const light = lightness(picture);
	yield;
	const near = blur(light, width, height, 0.8 * grain);
	yield;
	const far = blur(light, width, height, 1.9 * grain);
	yield;
	const edge = new Float32Array(light.length);
	for (let i = 0; i < edge.length; i++) edge[i] = far[i] - near[i];
	const faint = Math.max(1.2, shareBelow(edge, 0.74)), strong = Math.max(faint + 4, shareBelow(edge, 0.965));
	yield;
	const pool = haze(light, width, height, 3 * grain);
	yield;
	const deep = shareBelow(light, 0.05), bright = Math.max(deep + 40, shareBelow(light, 0.95));
	const paper = grainOf(width, height, 7, 5);
	const line = new Float32Array(light.length), wash = new Float32Array(light.length);
	for (let i = 0; i < line.length; i++) {
		paper[i] += 231;
		line[i] = 1 - smooth((edge[i] - faint) / (strong - faint)) * 0.84;
		wash[i] = 0.3 + 0.7 * clamp01((pool[i] - deep) / (bright - deep));
	}
	const soft: Float32Array[] = [];
	for (const channel of [0, 1, 2]) {
		yield;
		const one = new Float32Array(light.length);
		for (let i = 0; i < one.length; i++) one[i] = data[i * 4 + channel];
		soft.push(haze(one, width, height, 3.4 * grain));
	}
	yield;
	// Lighter places take the wash a little later.
	const spread = (seed: number) => inOrder(width, height, 4 * grain, (x, y) =>
		liquid(x, y, 58 * grain, seed) * 90 + x * (42 / width) + pool[Math.min(y | 0, height - 1) * width + Math.min(x | 0, width - 1)] * 0.12);
	const first = spread(21);
	yield;
	const second = spread(43);
	return (out, share) => {
		const wet = share * 1.75, bleed = (share - 0.2) * 1.42;
		for (let i = 0, p = 0; i < light.length; i++, p += 4) {
			const drawn = paper[i] * line[i];
			// Where the wash ends the ink gathers: a thin darker rim that dries away behind it.
			const reach = wet - first[i];
			let gray = drawn;
			if (reach > 0) {
				const washed = drawn * wash[i];
				gray += (washed - drawn) * smooth(reach / 0.05);
				gray -= 34 * smooth(reach / 0.02) * Math.exp(-reach * 13);
			}
			let r = gray, g = gray, b = gray;
			const run = bleed - second[i] * 0.86;
			if (run > 0) {
				const stain = smooth(run / 0.1), wetPaper = (0.55 + 0.45 * line[i]) * (paper[i] / 231);
				r += (soft[0][i] * wetPaper - r) * stain; g += (soft[1][i] * wetPaper - g) * stain; b += (soft[2][i] * wetPaper - b) * stain;
				const clear = smooth((run - 0.07) / 0.2);
				r += (data[p] - r) * clear; g += (data[p + 1] - g) * clear; b += (data[p + 2] - b) * clear;
			}
			out[p] = r; out[p + 1] = g; out[p + 2] = b; out[p + 3] = data[p + 3];
		}
	};
}

// ---------------------------------------------------------------- darkroom

/** Blank paper in the bath: the shadows come up first, then the rest, and last the color. */
function* darkroom(picture: Pixels, grain: number): Steps {
	const { width, height, data } = picture;
	const light = lightness(picture);
	yield;
	const bath = inOrder(width, height, 6 * grain, (x, y) => liquid(x, y, 80 * grain, 17) + Math.hypot(x - width * 0.42, y - height * 0.55) / width);
	yield;
	const paper = grainOf(width, height, 5, 23);
	const deep = shareBelow(light, 0.02), bright = Math.max(deep + 40, shareBelow(light, 0.98));
	const start = new Float32Array(light.length);
	for (let i = 0; i < start.length; i++) {
		paper[i] += 222;
		start[i] = Math.pow(clamp01((light[i] - deep) / (bright - deep)), 0.8) * 0.36 + bath[i] * 0.13 - 0.05;
	}
	return (out, share) => {
		for (let i = 0, p = 0; i < light.length; i++, p += 4) {
			const up = smooth((share - start[i]) / 0.42);
			const color = smooth((share - 0.35 - start[i] * 0.42) / 0.5);
			const gray = paper[i] + (light[i] - paper[i]) * up;
			out[p] = gray + (data[p] - light[i]) * color * up;
			out[p + 1] = gray + (data[p + 1] - light[i]) * color * up;
			out[p + 2] = gray + (data[p + 2] - light[i]) * color * up;
			out[p + 3] = data[p + 3];
		}
	};
}

// ---------------------------------------------------------------- mosaic

/** Big gray stones that break into smaller ones, warm up, and end as the picture. */
function* mosaic(picture: Pixels, grain: number): Steps {
	const { width, height, data } = picture;
	const light = lightness(picture);
	const deep = shareBelow(light, 0.03), bright = Math.max(deep + 60, shareBelow(light, 0.97));
	const smallest = Math.max(1, Math.round(2 * grain));
	const sizes = [16, 8, 4, 2, 1].map((times) => times * smallest);
	yield;
	const order = tide(width, height, grain, 29);
	/** For every size, biggest first: the mean color of each stone, and the share at which it breaks out of the bigger one. */
	const levels: { size: number; across: number; mean: Float32Array; at: Float32Array }[] = [];
	let sums = new Float64Array(0), before = 0;
	for (let level = sizes.length - 1; level >= 0; level--) {
		yield;
		const size = sizes[level], across = Math.ceil(width / size), down = Math.ceil(height / size);
		// Red, green, blue, order and weight of every stone; the bigger ones add up the smaller ones.
		const here = new Float64Array(across * down * 5);
		if (level === sizes.length - 1) {
			for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i++) {
				const at = (((y / size) | 0) * across + ((x / size) | 0)) * 5, p = i * 4, weight = data[p + 3] + 0.001;
				here[at] += data[p] * weight; here[at + 1] += data[p + 1] * weight; here[at + 2] += data[p + 2] * weight;
				here[at + 3] += order[i] * weight; here[at + 4] += weight;
			}
		} else {
			for (let i = 0; i < sums.length; i += 5) {
				const cell = i / 5, at = (((cell / before) >> 1) * across + ((cell % before) >> 1)) * 5;
				for (let c = 0; c < 5; c++) here[at + c] += sums[i + c];
			}
		}
		const mean = new Float32Array(across * down * 3), at = new Float32Array(across * down);
		for (let cell = 0; cell < at.length; cell++) {
			const weight = here[cell * 5 + 4];
			for (let c = 0; c < 3; c++) mean[cell * 3 + c] = here[cell * 5 + c] / weight;
			at[cell] = level * 0.125 - 0.08 + (here[cell * 5 + 3] / weight) * 0.2 + hash(cell % across, (cell / across) | 0, level) * 0.12;
		}
		levels.unshift({ size, across, mean, at });
		sums = here; before = across;
	}
	const last = levels[levels.length - 1];
	return (out, share) => {
		for (let row = 0; row * smallest < height; row++) for (let column = 0; column < last.across; column++) {
			let r = 0, g = 0, b = 0, began = -1;
			for (const level of levels) {
				const cell = ((row * smallest / level.size) | 0) * level.across + ((column * smallest / level.size) | 0);
				began = Math.max(began + 0.03, level.at[cell]);
				const broken = level === levels[0] ? 1 : smooth((share - began) / 0.05);
				if (broken === 0) break;
				r += (level.mean[cell * 3] - r) * broken; g += (level.mean[cell * 3 + 1] - g) * broken; b += (level.mean[cell * 3 + 2] - b) * broken;
			}
			const cell = row * last.across + column;
			const color = smooth((share - 0.2 - (levels[2].at[((row >> 2) * levels[2].across) + (column >> 2)] - 0.21) * 1.5) / 0.3);
			const whole = smooth((share - 0.74 - (last.at[cell] - 0.48) * 0.5) / 0.1);
			const right = Math.min(width, (column + 1) * smallest), end = Math.min(height, (row + 1) * smallest);
			const tone = r * 0.299 + g * 0.587 + b * 0.114;
			const lift = (28 + clamp01((tone - deep) / (bright - deep)) * 200 - tone) * 0.5 * (1 - color);
			for (let y = row * smallest; y < end; y++) for (let x = column * smallest; x < right; x++) {
				const i = y * width + x, p = i * 4;
				// While it is gray, a flat picture gets a little more contrast, or its stones all look alike.
				const gray = tone + (light[i] - tone) * whole + lift * (1 - whole);
				const red = r + (data[p] - r) * whole, green = g + (data[p + 1] - g) * whole, blue = b + (data[p + 2] - b) * whole;
				out[p] = gray + (red - gray) * color; out[p + 1] = gray + (green - gray) * color; out[p + 2] = gray + (blue - gray) * color;
				out[p + 3] = data[p + 3];
			}
		}
	};
}
