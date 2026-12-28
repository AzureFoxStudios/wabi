import { describe, expect, test } from 'bun:test';
import { aimOf, Glide, landing, landingMs, NOT_YET, QUICKEST_MS, sentOf } from './pace';
import { fitRow } from './row';

describe('what was sent of each file', () => {
	test('files go up one after another, each over its own part of the whole', () => {
		const at = (overall: number) => [0, 1, 2].map((index) => Math.round(sentOf(overall, index, 3).share * 100));
		expect(at(0)).toEqual([0, 0, 0]);
		expect(at(100 / 6)).toEqual([50, 0, 0]);
		expect(at(100 / 3)).toEqual([100, 0, 0]);
		expect(at(50)).toEqual([100, 50, 0]);
		expect(at(100)).toEqual([100, 100, 100]);
	});
	test('thirds and sevenths do not start the next file by a rounding error', () => {
		for (const count of [3, 6, 7, 9, 11, 13, 20]) for (let done = 1; done < count; done++) {
			const overall = (done / count) * 100;
			expect(sentOf(overall, done, count)).toEqual({ share: 0, past: false });
			expect(sentOf(overall, done - 1, count)).toEqual({ share: 1, past: false });
		}
	});
	test('a picture is only finished once the upload has moved past its file', () => {
		expect(aimOf(sentOf(50, 0, 2))).toBe(NOT_YET);
		expect(aimOf(sentOf(51, 0, 2))).toBe(1);
		expect(aimOf(sentOf(100, 1, 2))).toBe(NOT_YET);
		expect(aimOf(sentOf(100, 0, 1))).toBeLessThan(1);
	});
});

describe('gliding between two reports', () => {
	const run = (glide: Glide, frames: number, ms = 16) => {
		const seen: number[] = [];
		for (let i = 0; i < frames; i++) { glide.step(ms); seen.push(glide.shown); }
		return seen;
	};
	test('never ahead of what was sent, never backwards, and it gets there', () => {
		const glide = new Glide();
		let now = 0, before = 0;
		for (const sent of [0.33, 0.67, 0.94]) {
			glide.to(sent, now);
			for (const shown of run(glide, 60)) {
				expect(shown).toBeLessThanOrEqual(sent);
				expect(shown).toBeGreaterThanOrEqual(before);
				before = shown;
			}
			now += 960;
		}
		run(glide, 200);
		expect(glide.shown).toBe(0.94);
	});
	test('a slow line moves the picture slowly instead of in jerks', () => {
		const glide = new Glide();
		glide.to(0.1, 0);
		run(glide, 200);
		glide.to(0.2, 3000);
		run(glide, 60);
		expect(glide.shown).toBeLessThan(0.16);
		expect(glide.shown).toBeGreaterThan(0.1);
	});
	test('a whole file reported at once still takes its time', () => {
		const glide = new Glide();
		glide.to(1, 0);
		run(glide, Math.floor((QUICKEST_MS * 0.6) / 16));
		expect(glide.shown).toBeLessThan(0.65);
		run(glide, 60);
		expect(glide.shown).toBe(1);
	});
	test('it says when nothing is left to draw', () => {
		const glide = new Glide();
		glide.to(0.5, 0);
		run(glide, 400);
		expect(glide.step(16)).toBe(false);
	});
	test('a stopped upload runs back to nothing', () => {
		const glide = new Glide();
		glide.to(0.8, 0);
		run(glide, 400);
		glide.to(0, 7000);
		const back = run(glide, 60);
		expect(back.every((value, i) => i === 0 || value <= back[i - 1])).toBe(true);
		expect(glide.shown).toBe(0);
	});
});

test('finishing takes under 0.7 seconds, and only a moment when little is left', () => {
	expect(landingMs(0)).toBeLessThanOrEqual(700);
	expect(landingMs(NOT_YET)).toBeLessThan(300);
	for (const from of [0, 0.4, 0.94]) {
		expect(landing(from, 0)).toBe(from);
		expect(landing(from, landingMs(from))).toBe(1);
	}
});

describe('the row', () => {
	const width = (row: ReturnType<typeof fitRow>) => [...row.widths, ...(row.more ? [row.moreWidth] : [])].reduce((sum, one) => sum + one + 8, -8);
	test('one picture keeps its shape', () => {
		expect(fitRow([1.5], 540, 136, 8)).toEqual({ widths: [204], more: 0, moreWidth: 76 });
	});
	test('it never runs out of its room and never loses a file', () => {
		for (const room of [240, 330, 540, 700]) for (const height of [104, 136]) for (let count = 1; count <= 30; count++) {
			const row = fitRow(Array.from({ length: count }, (_, i) => [1.5, 0.66, 1, 1.78, 3][i % 5]), room, height, 8);
			expect(width(row)).toBeLessThanOrEqual(room);
			expect(row.widths.length).toBeGreaterThan(0);
			expect(row.widths.length + row.more).toBe(count);
		}
	});
	test('a shape nobody knows is no reason to fail', () => {
		expect(fitRow([Number.NaN, 0], 540, 136, 8).widths.every((one) => one > 0)).toBe(true);
	});
});
