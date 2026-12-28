import { describe, expect, test } from 'bun:test';
import { PICTURE_KINDS, type PictureKind } from './kinds';
import { painter, prepare, type Pixels } from './paint';

/** A small picture with every sort of place in it: sky, a warm sun, dark ground, flat gray, see-through. */
function sample(width = 96, height = 64): Pixels {
	const data = new Uint8ClampedArray(width * height * 4);
	for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
		const p = (y * width + x) * 4, sun = Math.hypot(x - width * 0.7, y - height * 0.4) < height * 0.2;
		const [r, g, b] = sun ? [250, 170, 60] : y > height * 0.7 ? [30 + x / 2, 70, 40] : [60, 110 + y, 200 - x / 2];
		data[p] = r; data[p + 1] = g; data[p + 2] = b; data[p + 3] = x < 4 && y < 4 ? 0 : 255;
	}
	return { width, height, data };
}
const picture = sample();
const GRAIN = 1;
const look = (kind: PictureKind, share: number) => {
	const out = new Uint8ClampedArray(picture.data.length);
	painter(kind, picture, GRAIN)(out, share);
	return out;
};
/** How far the picture is from gray, over all pixels. */
const colorIn = (data: Uint8ClampedArray) => {
	let sum = 0;
	for (let p = 0; p < data.length; p += 4) sum += Math.max(data[p], data[p + 1], data[p + 2]) - Math.min(data[p], data[p + 1], data[p + 2]);
	return sum / (data.length / 4);
};
const apart = (a: Uint8ClampedArray, b: Uint8ClampedArray) => a.reduce((sum, value, i) => sum + Math.abs(value - b[i]), 0) / a.length;

describe.each(PICTURE_KINDS.map((kind) => [kind] as const))('%s', (kind) => {
	test('nothing sent shows no color at all', () => {
		const start = look(kind, 0);
		for (let p = 0; p < start.length; p += 4) {
			expect(Math.max(start[p], start[p + 1], start[p + 2]) - Math.min(start[p], start[p + 1], start[p + 2])).toBeLessThanOrEqual(1);
		}
		expect(look(kind, -1)).toEqual(start);
	});

	test('everything sent is the picture itself, byte for byte', () => {
		expect<Uint8ClampedArray>(look(kind, 1)).toEqual(picture.data);
		expect<Uint8ClampedArray>(look(kind, 1.4)).toEqual(picture.data);
	});

	test('more sent never shows less color, and never more than the picture has', () => {
		const draw = painter(kind, picture, GRAIN), out = new Uint8ClampedArray(picture.data.length);
		const all = colorIn(picture.data);
		let before = -1;
		for (let step = 0; step <= 100; step++) {
			draw(out, step / 100);
			const now = colorIn(out);
			// Rounding to whole numbers may take back a trace; a viewer never sees a hundredth of a step.
			expect(now).toBeGreaterThanOrEqual(before - 0.05);
			expect(now).toBeLessThanOrEqual(all + 0.5);
			before = now;
		}
	});

	test('a picture barely sent looks unfinished, one nearly sent nearly done', () => {
		const all = colorIn(picture.data);
		expect(colorIn(look(kind, 0.1))).toBeLessThan(all * 0.3);
		expect(colorIn(look(kind, 0.94))).toBeLessThan(all);
		expect(colorIn(look(kind, 0.94))).toBeGreaterThan(all * 0.7);
	});

	test('the last step into the finished picture is small enough not to flash', () => {
		expect(apart(look(kind, 0.999), picture.data)).toBeLessThan(2);
	});

	test('the same share always looks the same, whatever was drawn before', () => {
		const draw = painter(kind, picture, GRAIN), out = new Uint8ClampedArray(picture.data.length);
		draw(out, 0.8);
		draw(out, 0.3);
		expect(out).toEqual(look(kind, 0.3));
	});

	test('what is see-through stays so', () => {
		const half = look(kind, 0.5);
		for (let p = 3; p < half.length; p += 4) expect(half[p]).toBe(picture.data[p]);
	});

	test('getting ready is cut into pieces, so that typing goes on meanwhile', () => {
		expect([...prepare(kind, picture, GRAIN)].length).toBeGreaterThanOrEqual(1);
	});

	test('one pixel, and pictures thinner than a dot, do not break it', () => {
		for (const [width, height] of [[1, 1], [1, 40], [40, 1], [7, 3]]) {
			const tiny = sample(width, height), out = new Uint8ClampedArray(tiny.data.length);
			const draw = painter(kind, tiny);
			for (const share of [0, 0.5, 1]) draw(out, share);
			expect<Uint8ClampedArray>(out).toEqual(tiny.data);
		}
	});
});

test('half way, no two kinds look alike', () => {
	const halves = PICTURE_KINDS.map((kind) => look(kind, 0.4));
	for (let a = 0; a < halves.length; a++) for (let b = a + 1; b < halves.length; b++) {
		expect(apart(halves[a], halves[b])).toBeGreaterThan(8);
	}
});

test('the color flood has colored about as much of the picture as was sent', () => {
	const flat: Pixels = { width: 120, height: 80, data: new Uint8ClampedArray(120 * 80 * 4).map((_, i) => [40, 120, 210, 255][i % 4]) };
	const out = new Uint8ClampedArray(flat.data.length), draw = painter('flood', flat, 0.6);
	for (const share of [0.25, 0.5, 0.75]) {
		draw(out, share);
		expect(Math.abs(colorIn(out) / colorIn(flat.data) - share)).toBeLessThan(0.08);
	}
});
