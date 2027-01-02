import { expect, test } from 'bun:test';
import { costAside, costsNothing } from './shaderPlayer';

test('what a frame aside took lies between the last two looks', () => {
	expect(costAside(1000, 1000, 1004)).toBe(2);
	expect(costAside(1000, 1340, 1346)).toBe(343);
});
test('a page that was held up says neither that it was fast nor that it was slow', () => {
	// The first look came late: it may have been there all the time, or only just.
	expect(costAside(1000, 1000, 1400)).toBeNull();
	expect(costAside(1000, 1009, 1400)).toBeNull();
});

test('it goes to sixty frames a second and stays there, whatever one late frame says', () => {
	expect(costsNothing([4], false)).toBe(false);
	expect(costsNothing([4, 5, 4, 30, 5, 4], false)).toBe(true);
	expect(costsNothing([4, 10, 11, 30, 11, 10], true)).toBe(true);
	expect(costsNothing([10, 11, 10, 11, 10, 11], false)).toBe(false);
	expect(costsNothing([14, 15, 14, 5, 16, 14], true)).toBe(false);
	// Right after another size nothing is known yet: it keeps the pace it had.
	expect(costsNothing([], true)).toBe(true);
});
