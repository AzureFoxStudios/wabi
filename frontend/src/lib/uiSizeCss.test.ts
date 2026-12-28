import { describe, expect, test } from 'bun:test';
import { windowShares } from '../../scripts/ui-size-css';

describe('shares of the window', () => {
	test('go through the variables', () => {
		expect(windowShares('100dvh')).toBe('calc(100 * var(--ui-dvh))');
		expect(windowShares('min(640px, calc(100vw - 32px))')).toBe('min(640px, calc(calc(100 * var(--ui-vw)) - 32px))');
		expect(windowShares('clamp(24px, 2.5vw, 1rem)')).toBe('clamp(24px, calc(2.5 * var(--ui-vw)), 1rem)');
		expect(windowShares('-18vh')).toBe('calc(-18 * var(--ui-vh))');
	});
	test('leave every other value alone', () => {
		for (const value of ['1px', '#50vh', 'url(/a/100vh.png)', '"100vh"', 'var(--w-100vh)', 'calc(100 * var(--ui-dvh))']) expect(windowShares(value)).toBe(value);
	});
});
