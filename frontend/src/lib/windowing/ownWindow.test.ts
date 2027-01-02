import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Glob } from 'bun';
import { withoutPhone } from './ownWindow';

test('no width counts as a phone in a window of its own, and nothing else changes', () => {
	expect(withoutPhone('(max-width: 768px)')).toBe('not all');
	expect(withoutPhone('(width <= 768px)')).toBe('not all');
	expect(withoutPhone('(max-width: 768px), (pointer: coarse)')).toBe('not all, (pointer: coarse)');
	expect(withoutPhone('(min-width: 600px) and (max-width: 768px)')).toBe('not all');
	expect(withoutPhone('(max-height: 830px) and (min-width: 768.02px)')).toBe('(max-height: 830px) and (min-width: 0px)');
	for (const other of ['(max-width: 560px)', '(prefers-reduced-motion: reduce)', '(min-width: 769px) and (max-width: 1023px)']) expect(withoutPhone(other)).toBe(other);
});

test('every way the styles write the phone is known', async () => {
	const left: string[] = [];
	for await (const file of new Glob('src/**/*.{css,svelte}').scan('.')) {
		for (const [, query] of readFileSync(file, 'utf8').matchAll(/@media([^{]*76[78][^{]*)\{/g)) {
			const without = withoutPhone(query.trim());
			if (/76[78]/.test(without)) left.push(`${file}: ${query.trim()}`);
		}
	}
	expect(left).toEqual([]);
});
