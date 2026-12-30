import { expect, test } from 'bun:test';
import { waitAfter } from './load';

test('it waits longer after each time it did not come', () => {
	expect([1, 2, 3, 4, 50].map(waitAfter)).toEqual([5, 15, 60, 60, 60]);
});
