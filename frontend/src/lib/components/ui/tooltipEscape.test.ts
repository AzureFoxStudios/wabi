import { describe, expect, test } from 'bun:test';
import { escapeIsForAnotherSurface } from './tooltipEscape';

const inside = {} as Element, outside = {} as Element;
const surface = { contains: (node: unknown) => node === inside };
const active = (found: unknown) => ({ closest: () => found }) as unknown as Element;

describe('a tooltip and Escape', () => {
	// Regression: a tab's tooltip took the Escape meant for the open More menu, which stayed open.
	test('an open menu keeps its Escape when the tooltip belongs to something behind it', () => {
		expect(escapeIsForAnotherSurface(active(surface), outside)).toBe(true);
	});

	test('inside the same menu or dialog the tooltip goes first and the surface stays', () => {
		expect(escapeIsForAnotherSurface(active(surface), inside)).toBe(false);
	});

	test('with nothing open the tooltip closes', () => {
		expect(escapeIsForAnotherSurface(active(null), outside)).toBe(false);
		expect(escapeIsForAnotherSurface(null, outside)).toBe(false);
	});
});
