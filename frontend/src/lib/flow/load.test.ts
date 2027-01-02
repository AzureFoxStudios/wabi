import { expect, test } from 'bun:test';
import { answered, waitAfter } from './load';

test('it waits longer after each time it did not come', () => {
	expect([1, 2, 3, 4, 50].map(waitAfter)).toEqual([5, 15, 60, 60, 60]);
});

test('only a clear no from the server means that the page is old', () => {
	expect([404, 410, 403].map(answered)).toEqual([true, true, true]);
	expect([undefined, 408, 429, 500, 502, 503].map(answered)).toEqual([false, false, false, false, false, false]);
});
