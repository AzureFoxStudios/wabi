import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { NOT_YET } from './pace';
import type { Pixels } from './paint';
import { Tile } from './tile';

/** A canvas that only remembers what was put on it, and a clock turned by hand. */
let frames: ((now: number) => void)[] = [];
let now = 0;
let drawn: Uint8ClampedArray[] = [];
const g = globalThis as Record<string, unknown>;
const names = ['requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback'] as const;
const before = names.map((name) => g[name]);
const clock = performance.now;

beforeEach(() => {
	frames = []; drawn = []; now = 1000;
	g.requestAnimationFrame = (run: (now: number) => void) => frames.push(run);
	g.cancelAnimationFrame = () => { frames = []; };
	g.requestIdleCallback = (run: () => void) => { queueMicrotask(run); return 1; };
	performance.now = () => now;
});
afterEach(() => { names.forEach((name, i) => { g[name] = before[i]; }); performance.now = clock; });

const canvas = () => ({
	width: 0, height: 0,
	getContext: () => ({
		createImageData: (width: number, height: number) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
		putImageData: (image: ImageData) => drawn.push(image.data.slice())
	})
}) as unknown as HTMLCanvasElement;
const picture: Pixels = { width: 150, height: 100, data: new Uint8ClampedArray(150 * 100 * 4).map((_, i) => [200, 90, 40, 255][i % 4]) };
/** Turns the clock until nothing asks for a frame any more; how many frames that took. */
function run(most = 2000): number {
	let count = 0;
	while (frames.length && count < most) { now += 16; count += 1; frames.shift()!(now); }
	return count;
}
const colorIn = (data: Uint8ClampedArray) => { let sum = 0; for (let p = 0; p < data.length; p += 4) sum += data[p] - data[p + 2]; return sum; };
const all = colorIn(picture.data);
const last = () => colorIn(drawn[drawn.length - 1]);

describe('one picture', () => {
	test('it draws while something changes and not once more', async () => {
		const tile = new Tile(canvas());
		await tile.show(picture, 'flood');
		run();
		const quiet = drawn.length;
		expect(frames.length).toBe(0);
		tile.follow({ share: 0.5, past: false });
		expect(run()).toBeGreaterThan(20);
		expect(frames.length).toBe(0);
		expect(drawn.length).toBeGreaterThan(quiet);
	});
	test('sent but not handed over never looks finished; handed over, it is the picture itself', async () => {
		const tile = new Tile(canvas());
		await tile.show(picture, 'flood');
		tile.follow({ share: 1, past: false });
		run();
		expect(last()).toBeLessThan(all * 0.99);
		expect(last()).toBeGreaterThan(all * (NOT_YET - 0.1));
		let done = false;
		tile.arrive(0, () => { done = true; });
		expect(run()).toBeLessThan(50);
		expect(done).toBe(true);
		expect(drawn[drawn.length - 1]).toEqual(picture.data);
	});
	test('a stopped upload loses its color again, and later news of it changes nothing', async () => {
		const tile = new Tile(canvas());
		await tile.show(picture, 'dots');
		tile.follow({ share: 0.9, past: false });
		run();
		tile.drain();
		tile.follow({ share: 1, past: true });
		run();
		expect(Math.abs(last())).toBeLessThan(all * 0.01);
	});
	test('less motion: no frames at all, gray until the file is up, then the picture', async () => {
		const tile = new Tile(canvas(), true);
		await tile.show(picture, 'ink');
		for (const share of [0.2, 0.6, 1]) tile.follow({ share, past: false });
		expect(run()).toBeLessThanOrEqual(1);
		expect(Math.abs(last())).toBeLessThan(all * 0.01);
		tile.follow({ share: 1, past: true });
		expect(frames.length).toBe(0);
		expect(drawn[drawn.length - 1]).toEqual(picture.data);
	});
	test('closed, it gives its memory back and never draws again', async () => {
		const element = canvas(), tile = new Tile(element);
		await tile.show(picture, 'mosaic');
		tile.follow({ share: 0.5, past: false });
		tile.close();
		const count = drawn.length;
		run();
		tile.follow({ share: 0.8, past: false });
		run();
		expect([element.width, element.height, drawn.length]).toEqual([0, 0, count]);
	});
	test('closed while it was still getting ready, it stays away', async () => {
		const tile = new Tile(canvas());
		const shown = tile.show(picture, 'ink');
		tile.close();
		expect(await shown).toBe(false);
		expect(drawn.length).toBe(0);
	});
});
