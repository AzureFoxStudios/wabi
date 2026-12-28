import { describe, expect, test } from 'bun:test';
import { hasUnseen } from './seen';

function store(start: Record<string, string> = {}) {
	const kept = new Map(Object.entries(start));
	return { kept, getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) };
}

describe('the dot for What\'s new', () => {
	test('a new device gets no dot now, and one at the next update', () => {
		const device = store();
		expect(hasUnseen('2026-12-28', device)).toBe(false);
		expect(hasUnseen('2026-12-28', device)).toBe(false);
		expect(hasUnseen('2027-01-03', device)).toBe(true);
	});

	test('a build without notes, and a device that keeps nothing, show none', () => {
		expect(hasUnseen('', store({ wabi_whats_new_seen: '2026-12-28' }))).toBe(false);
		expect(hasUnseen('2026-12-28', null)).toBe(false);
		expect(hasUnseen('2026-12-28', { getItem: () => { throw new Error('blocked'); }, setItem: () => {} })).toBe(false);
	});
});
