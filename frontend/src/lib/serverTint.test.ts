import { describe, expect, test } from 'bun:test';
import { serverTint } from './serverTint';
import { identityInk } from './theme/roles';
import { THEMES } from './theme/themes';

describe('server stamp colour', () => {
	test('the server\'s own accent wins', () => {
		expect(serverTint({ url: 'https://a.example', effectiveAccentColor: '#123456' })).toBe('#123456');
	});

	test('the same address always gets the same colour, however it was typed', () => {
		const one = serverTint({ url: 'https://harbor.example' });
		expect(serverTint({ url: ' https://Harbor.example/ ' })).toBe(one);
	});

	test('a handful of servers do not all share one colour', () => {
		const seen = new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((name) => serverTint({ url: `https://${name}.example` })));
		expect(seen.size).toBeGreaterThan(3);
	});

	test('every colour can be drawn on every theme', () => {
		const tints = new Set(Array.from({ length: 200 }, (_, i) => serverTint({ url: `https://s${i}.example` })));
		for (const theme of Object.values(THEMES)) for (const tint of tints) expect(identityInk(tint, theme)).not.toBeNull();
	});
});
