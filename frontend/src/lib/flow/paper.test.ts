import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { THEMES } from '$lib/theme/themes';
import { contrastRatio, deriveRoles, hueGap, mixHex, toHex } from '$lib/theme/roles';
import { secondColor } from './look';

// The Reader keeps its own paper under every theme, so a theme's signal colours are mixed with its ink there.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('signal colours of a map can be seen on every paper of the Reader, with every theme', () => {
	const reader = read('../../styles/components/reader-tab.css');
	const papers = [...reader.matchAll(/--reader-paper: (#\w+);\s*--reader-ink: (#\w+);/g)].map(([, paper, ink]) => ({ paper, ink }));
	expect(papers.length).toBe(3);
	const mixes = [...read('./flow.css').matchAll(/--flow-paper-(\w+): color-mix\(in srgb, var\(--w-(\w+)\) (\d+)%, var\(--reader-ink\)\)/g)];
	expect(mixes.map(([, name]) => name)).toEqual(['online', 'warn', 'seal']);
	for (const theme of Object.values(THEMES)) for (const [, , role, share] of mixes) for (const { paper, ink } of papers) {
		const color = mixHex(ink, toHex(deriveRoles(theme)[`--w-${role}`])!, Number(share) / 100);
		expect(contrastRatio(color, paper), `${theme.id} ${role} on ${paper}`).toBeGreaterThanOrEqual(3);
	}
});

test('the first and the second thing that travels never have the same colour', () => {
	for (const theme of Object.values(THEMES)) {
		const roles = deriveRoles(theme);
		expect(hueGap(roles['--w-accent'], roles[`--w-${secondColor(theme)}`]), theme.id).toBeGreaterThan(35);
	}
	expect(secondColor(THEMES.dark)).toBe('online');
	expect(secondColor(THEMES.forest)).toBe('warn');
});
