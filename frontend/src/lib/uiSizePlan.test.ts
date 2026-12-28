import { describe, expect, test } from 'bun:test';
import { planUiSize } from './uiSizePlan';

const plan = (size: number, width: number, way: 'page' | 'css', text = 1) => planUiSize({ size, text, width, way });

describe('interface size on a screen', () => {
	test('a normal computer window takes every size whole', () => {
		for (const size of [0.9, 1, 1.12, 1.25, 1.5]) {
			expect(plan(size, 1536, 'css')).toEqual({ zoom: size, text: 1, heldBack: false });
			expect(plan(size, 1200, 'page')).toEqual({ zoom: size, text: 1, heldBack: false });
		}
	});

	test('a phone stops at a 320 px layout and the text makes up the rest', () => {
		for (const width of [360, 390, 412, 430]) for (const size of [1.12, 1.25, 1.5]) {
			const { zoom, text } = plan(size, width, 'page');
			expect(width / zoom).toBeGreaterThanOrEqual(320);
			expect(zoom * text).toBeCloseTo(size, 2);
		}
		expect(plan(1.12, 390, 'page').heldBack).toBe(false);
		expect(plan(1.25, 390, 'page').heldBack).toBe(true);
	});

	test('a small browser window keeps the room the computer layout needs', () => {
		const { zoom } = plan(1.5, 1000, 'css');
		expect(1000 / zoom).toBeGreaterThanOrEqual(769);
		// A tab as narrow as a phone already has the phone layout.
		expect(500 / plan(1.5, 500, 'css').zoom).toBeGreaterThanOrEqual(320);
	});

	test('a text size chosen earlier is kept, and never made smaller', () => {
		expect(plan(1, 1536, 'css', 1.25)).toEqual({ zoom: 1, text: 1.25, heldBack: false });
		expect(plan(1.5, 390, 'page', 1.5).text).toBe(1.5);
		expect(plan(1.5, 320, 'page', 1.25).text).toBe(1.5);
	});

	test('smaller is never held back, and nonsense is 100%', () => {
		expect(plan(0.9, 320, 'page')).toEqual({ zoom: 0.9, text: 1, heldBack: false });
		expect(plan(Number.NaN, 1536, 'css').zoom).toBe(1);
		expect(plan(9, 1536, 'css').zoom).toBe(1.5);
		expect(plan(1.25, 0, 'css').zoom).toBe(1.25);
	});
});
