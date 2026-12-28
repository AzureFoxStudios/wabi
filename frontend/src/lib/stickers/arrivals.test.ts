import { test, expect } from 'bun:test';
import { recentArrivals } from './arrivals';

test('a bundled cue is eligible once across scroll, acknowledgement and room remounts', () => {
	const first = recentArrivals();
	expect(first('a', 'm', 10000, 10000)).toBe(true);
	expect(first('a', 'm', 10002, 10100)).toBe(false);
	expect(first('a', 'm', 10002, 19999)).toBe(false);
	expect(first('a', 'other', 10002, 10003)).toBe(true);
	expect(first('b', 'm', 10000, 10100)).toBe(true);
	expect(first('a', 'old', 10000, 20000)).toBe(false);
	expect(first('a', 'future', 15000, 10000)).toBe(false);
	expect(first('a', 'unknown', NaN, 10000)).toBe(false);
	expect(first('a', 'm', 24000, 24000)).toBe(true);
});
