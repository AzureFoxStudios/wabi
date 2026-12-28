import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { LOOKS } from '$lib/theme/looks';
import { characterFor } from '$lib/theme/roles';
import { THEMES } from '$lib/theme/themes';
import { FRAMES, isSticker, PAGE_LIMITS, writePage } from './model';
import { STARTERS, startPage } from './starters';
import { wearAttributes, wearStyle, wornTheme } from './wear';

const styles = new URL('../../styles/', import.meta.url);
const css = (path: string) => readFileSync(new URL(path, styles), 'utf8');

describe('a profile wears a theme on itself, not on the app', () => {
	test('every look and every character also dresses a profile', () => {
		const character = css('character.css');
		for (const id of new Set([...Object.keys(LOOKS), ...Object.values(THEMES).map(characterFor)])) {
			if (id !== 'soft') expect(character, id).toContain(`.w-wears[data-char='${id}']`);
			if (id in LOOKS) expect(css(`looks/${id}.css`), id).toContain(`.w-wears[data-char='${id}'] {`);
		}
	});

	test("a profile without a look starts from the defaults, not from the visitor's scenery", () => {
		expect(css('looks/material.css')).toMatch(/:root\[data-look\],\n\.w-wears \{[^}]*--k-scene: var\(--w-bg\)/);
	});

	test('only themes this app has are worn, and only their values reach the style', () => {
		for (const id of ['', 'nope', 'constructor', '__proto__', 'toString', null, undefined]) expect(wornTheme(id)).toBeNull();
		expect(wearStyle(null)).toBe('');
		expect(wearAttributes(null)).toEqual({});
		for (const theme of Object.values(THEMES)) {
			const style = wearStyle(theme);
			expect(style, theme.id).toContain('--w-text:');
			expect(style, theme.id).toMatch(/^(--[\w-]+:[^;{}]+;)+$/);
			expect(wearAttributes(theme)['data-char']).toBe(characterFor(theme));
		}
	});
});

describe('pages to start from', () => {
	test('each stands on a look, a frame and stickers that exist, and has its words', () => {
		for (const locale of ['en', 'es', 'th']) {
			const words = JSON.parse(readFileSync(new URL(`../i18n/locales/${locale}.json`, import.meta.url), 'utf8')).ppage;
			for (const { id } of STARTERS) expect([locale, id, Boolean(words[`starter_${id}`] && words[`starter_${id}_hint`])]).toEqual([locale, id, true]);
		}
		for (const starter of STARTERS) {
			expect(wornTheme(starter.look), starter.id).not.toBeNull();
			expect(FRAMES).toContain(starter.frame);
			expect(starter.stickers.every(isSticker), starter.id).toBe(true);
			expect(starter.stickers.length).toBeLessThanOrEqual(PAGE_LIMITS.stickers);
		}
	});

	test('nothing somebody left empty is published', () => {
		for (const starter of [null, ...STARTERS]) {
			const blocks = writePage(startPage(starter)).blocks as { type: string }[];
			expect(blocks.map(({ type }) => type)).toEqual(starter?.blocks.includes('games') ? ['games'] : []);
		}
	});
});

test('no part of a profile page renders markup or asks another server for a picture', () => {
	const folder = new URL('../components/profile/', import.meta.url);
	const parts = readdirSync(folder).filter((name) => name.endsWith('.svelte'));
	expect(parts.length).toBeGreaterThan(5);
	for (const name of parts) {
		const source = readFileSync(new URL(name, folder), 'utf8');
		expect(source, name).not.toContain('{@html');
		expect(source, name).not.toMatch(/<img\b|<iframe\b|steamstatic|akamai/);
	}
	// Covers and achievements are the pictures that a page may show besides uploads: from this server, and nowhere else.
	for (const name of ['GameCover.svelte', 'AchievementMark.svelte']) {
		const source = readFileSync(new URL(`../games/${name}`, import.meta.url), 'utf8');
		expect(source, name).toMatch(/import \{ \w+Picture \} from '(\.|\$lib\/games)\/art'/);
		expect(source, name).not.toMatch(/https?:|\{@html|steamstatic|akamai/);
	}
	const art = readFileSync(new URL('../games/art.ts', import.meta.url), 'utf8');
	expect(art.match(/fetch\(/g)).toHaveLength(1);
	expect(art).toContain("fetch(`${server.replace(/\\/+$/, '')}/api/games/${path}`");
	expect(art).not.toMatch(/https?:/);
});
