import { expect, test } from 'bun:test';
import { opacityOf } from './whatCovers';

test('how opaque a colour is, in each way a browser writes it', () => {
	for (const [colour, opacity] of [
		['rgb(1, 2, 3)', 1],
		['rgba(1, 2, 3, 0.4)', 0.4],
		['rgba(0, 0, 0, 0)', 0],
		['transparent', 0],
		['', 0],
		['color(srgb 0.1 0.2 0.3)', 1],
		['color(srgb 0.1 0.2 0.3 / 0.5)', 0.5],
		['oklab(0.5 0.1 0.1 / 25%)', 0.25]
	] as const) expect(opacityOf(colour), colour).toBe(opacity);
});
