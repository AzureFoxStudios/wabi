import { expect, test } from 'bun:test';
import { costAside } from './shaderPlayer';

test('what a frame aside took lies between the last two looks', () => {
	expect(costAside(1000, 1000, 1004)).toBe(2);
	expect(costAside(1000, 1340, 1346)).toBe(343);
});
test('a page that was held up says neither that it was fast nor that it was slow', () => {
	// The first look came late: it may have been there all the time, or only just.
	expect(costAside(1000, 1000, 1400)).toBeNull();
	expect(costAside(1000, 1009, 1400)).toBeNull();
});
