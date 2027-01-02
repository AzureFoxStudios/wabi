import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { get } from 'svelte/store';
import { ambientFor, dressTheme, NO_OVERRIDE, overrideApplies, SCENERIES, sceneryFor } from './ambientOverride';
import { buildCustomTheme, readableText, readsWell } from './customTheme';
import { gradientOf, panelColorCss, readGradient } from './panelColors';
import { contrastRatio, deriveRoles, luminance, mixHex, toHex } from './roles';
import { themeRecord } from './themeRecord';
import { THEMES } from './themes';
import { resolveEffectiveBackgroundImage, setAmbientState, setScenery, themeStore, wornCustomTheme } from './themeStore';
import type { CustomTheme } from '../../types/theme';
import type { Theme } from './themeTypes';

const paper = {
	colors: { bgSecondary: '#f6f1e6', bgTertiary: '#ebe3d2', bgPrimary: '#fffaf0', textPrimary: '#221d16', textSecondary: '#5b5242', accentHex: '#8a5a1c', accent: '#8a5a1c' }
};

describe('a custom theme', () => {
	test('a light page gets light field wells and a readable accent, not the default theme’s dark ones', () => {
		const roles = deriveRoles(buildCustomTheme(paper));
		expect(luminance(roles['--w-sink'])).toBeGreaterThan(0.7);
		for (const surface of ['--w-bg', '--w-raise', '--w-sink'] as const) {
			expect(contrastRatio(roles['--w-text'], roles[surface])).toBeGreaterThan(4.5);
			expect(contrastRatio(roles['--w-accent'], roles[surface])).toBeGreaterThanOrEqual(4.5);
		}
	});

	test('the accent chosen is the one that draws lines, even when the default seal would read better', () => {
		const theme = buildCustomTheme({ colors: { ...paper.colors, bgSecondary: '#101418', bgTertiary: '#1c2126', bgPrimary: '#0a0d10', textPrimary: '#f2f2f2', accentHex: '#2f6f8f', accent: '#2f6f8f' } });
		const [r, , b] = deriveRoles(theme)['--w-accent'].match(/\d+/g)!.map(Number);
		expect(b).toBeGreaterThan(r);
	});

	test('older saves that hold a gradient, or nothing, still build', () => {
		expect(buildCustomTheme({ colors: { ...paper.colors, bgPrimary: 'linear-gradient(red, blue)' } }).colors.modalBg).toMatch(/^#[0-9a-f]{6}$/);
		expect(buildCustomTheme(null).id).toBe('custom');
	});

	test('readable text passes on any page', () => {
		for (const page of ['#ffffff', '#777777', '#101010', '#c08030']) expect(readsWell(readableText(page).textPrimary, page)).toBe(true);
	});
});

describe('panel colors', () => {
	const css = (bg: string) => panelColorCss({ enabled: true, leftSidebar: { enabled: true, mode: 'solid', bg, autoText: true }, rightPanel: { enabled: true, mode: 'solid', bg } }, THEMES.dark);
	const role = (text: string, name: string) => text.match(new RegExp(`${name}: ([^;]+);`))![1];

	test('they set the roles the app is drawn with, readable on the color chosen', () => {
		for (const bg of ['#f4e9d8', '#23314a']) {
			const text = css(bg);
			expect(role(text, '--w-bg')).toBe(bg);
			expect(role(text, '--w-bg2')).toBe(bg);
			for (const name of ['--w-text', '--w-mute', '--w-faint', '--w-accent']) {
				expect(contrastRatio(role(text, name), bg)).toBeGreaterThanOrEqual(4.5);
			}
		}
	});

	test('older parts of the panel get text as readable as the newer ones, on a color in the middle too', () => {
		for (const bg of ['#a0a0a0', '#808080', '#c08030', '#f4e9d8', '#23314a']) {
			const text = css(bg);
			expect(contrastRatio(role(text, '--text-primary'), bg), bg).toBeGreaterThanOrEqual(4.5);
			expect(luminance(role(text, '--text-primary')) > 0.5, bg).toBe(luminance(role(text, '--w-text')) > 0.5);
		}
	});

	test('a color written with its see-through part is the same color', () => {
		for (const bg of ['#ffffffff', '#fffc', '#FFFFFF80']) {
			expect(role(css(bg), '--surface-base'), bg).toBe('#ffffff');
			expect(luminance(role(css(bg), '--text-primary')), bg).toBeLessThan(0.1);
			expect(readGradient(bg).from, bg).toBe('#ffffff');
		}
		expect(css('#12345')).toBe('');
		expect(css('#1234567')).toBe('');
	});

	test('the right panel paints itself, and glyphs in the signature color stay visible', () => {
		expect(css('#23314a')).toContain('.app-container .right-panel {');
		expect(contrastRatio(role(css('#23314a'), '--w-sig'), '#23314a')).toBeGreaterThanOrEqual(4.5);
		expect(panelColorCss({ enabled: false, leftSidebar: { enabled: true, bg: '#ffffff' } }, THEMES.dark)).toBe('');
	});
});

test('a panel fill from a file can only be a color or a gradient', () => {
	const css = (bg: string) => panelColorCss({ enabled: true, leftSidebar: { enabled: true, bg } }, THEMES.dark);
	for (const bg of ['red; } body { display: none } x {', 'url(https://example.test/x.png)', '#fff } * { color: red']) expect(css(bg)).toBe('');
	const fill = { angle: 45, from: '#112233', to: '#445566' };
	expect(readGradient(gradientOf(fill))).toEqual(fill);
	expect(css(gradientOf(fill))).toContain('background: linear-gradient(45deg, #112233 0%, #445566 100%) !important');
});

test('on a color somebody chose, a look steps back to materials that color was made readable for', () => {
	const white = (theme: Theme) => panelColorCss({ enabled: true, leftSidebar: { enabled: true, bg: '#ffffff' } }, theme);
	const css = white(THEMES.matrix);
	for (const rule of ['--k-row: var(--w-raise);', '--k-row-text: var(--w-text);', '--k-chip-text: var(--w-text);', '--k-field: var(--w-lift);']) expect(css).toContain(rule);
	const material = readFileSync(new URL('../../styles/looks/material.css', import.meta.url), 'utf8');
	for (const [, token] of css.matchAll(/(--k-[\w-]+): /g)) expect(material, token).toMatch(new RegExp(`\\t${token}: |var\\(${token}\\)`));
	expect(white(THEMES['wabi-ink'])).not.toContain('--k-');
});

describe('the moving background', () => {
	const rain = { effect: 'rain', intensity: 0.6, size: 1, speed: 1 };

	test('stays with the theme it was made on, or every theme when asked', () => {
		const [here, there] = [THEMES.light, THEMES.dark];
		expect(ambientFor(here, { ...rain, themeId: here.id })?.effect).toBe('rain');
		expect(ambientFor(there, { ...rain, themeId: here.id })).toBe(there.ambient);
		expect(ambientFor(there, { ...rain, themeId: here.id, globalOverride: true })?.effect).toBe('rain');
		expect(ambientFor(here, null)).toBe(here.ambient);
	});

	test('turning a theme’s own background off is remembered', () => {
		const moving = Object.values(THEMES).find((theme) => theme.ambient && theme.ambient.effect !== 'none')!;
		expect(ambientFor(moving, { ...rain, effect: 'none', themeId: moving.id })).toBeUndefined();
	});

	test('a look thickens its side columns for a background it did not choose', () => {
		const matrix = THEMES.matrix, own = matrix.look!;
		expect(dressTheme(matrix, matrix.ambient)).toBe(matrix);
		expect(dressTheme(matrix, { ...rain }).look).toEqual({ ...own, side: Math.max(own.side, own.stage) });
		// Nothing drifts in front of it, so there is nothing to thicken for.
		expect(dressTheme(matrix, undefined).look).toEqual(own);
		expect(dressTheme(THEMES['wabi-ink'], { ...rain }).look).toBeUndefined();
	});
});

const own = { effect: 'rain', intensity: 0.6, size: 1, speed: 1, themeId: 'light' };

describe('how much scenery there is counts on every theme', () => {
	test('moving unless something else was chosen, whichever theme is worn', () => {
		for (const theme of Object.values(THEMES)) {
			expect(sceneryFor(theme, null)).toBe('moving');
			for (const scenery of SCENERIES) expect(sceneryFor(theme, { ...own, state: { scenery } })).toBe(scenery);
			expect(sceneryFor(theme, { ...own, state: { scenery: 'nonsense' } })).toBe('moving');
		}
	});

	test('a background turned off before this could be chosen still holds still, on that theme only', () => {
		const off = { effect: 'none', intensity: 1, size: 1, speed: 1, themeId: 'matrix' };
		expect(sceneryFor(THEMES.matrix, off)).toBe('still');
		expect(sceneryFor(THEMES.ember, off)).toBe('moving');
	});

	test('still keeps the picture and drops what moves; plain drops both', () => {
		const { matrix } = THEMES;
		expect(dressTheme(matrix, matrix.ambient, 'still')).toMatchObject({ ambient: undefined, look: { still: true, plain: false } });
		expect(dressTheme(matrix, matrix.ambient, 'plain')).toMatchObject({ ambient: undefined, look: { still: true, plain: true } });
		// Nothing to stop: the very same theme, so the page is not painted again.
		const ink = THEMES['high-contrast'];
		expect(dressTheme(ink, ink.ambient, 'plain')).toBe(ink);
	});

	test('the old monitor and the scenery are kept in the record without changing the background', () => {
		const saved = { ...NO_OVERRIDE, state: { crtDistortion: 0.4, scenery: 'moving' } };
		for (const theme of Object.values(THEMES)) {
			expect(overrideApplies(theme, saved)).toBe(false);
			expect(ambientFor(theme, saved)).toBe(theme.ambient);
		}
		// The old monitor used to save a copy of the theme's own background beside its value.
		const copy = { ...THEMES.matrix.ambient!, themeId: 'matrix', state: { crtDistortion: 0.4 } };
		expect(ambientFor(THEMES.matrix, copy as never)).toBe(THEMES.matrix.ambient);
	});
});

describe('a theme somebody made', () => {
	const made = { name: 'Mine', colors: { primary: '#112233' }, panelColors: { sidebar: '#112233' } } as unknown as CustomTheme;

	test('is kept while another theme is worn, and only dresses the page while it is worn itself', () => {
		themeStore.reset();
		themeStore.load({ theme_id: 'custom', custom_theme: made });
		expect(wornCustomTheme(get(themeStore))).not.toBeNull();
		themeStore.setThemeId('matrix');
		expect(get(themeStore).customTheme).not.toBeNull();
		expect(wornCustomTheme(get(themeStore))).toBeNull();
		// The save that follows carries it, because the server replaces the whole record.
		expect(themeRecord(get(themeStore))).toMatchObject({ theme_id: 'matrix', custom_theme: get(themeStore).customTheme });
		themeStore.setThemeId('custom');
		expect(wornCustomTheme(get(themeStore))).not.toBeNull();
		themeStore.reset();
	});
});

describe('a theme somebody made can borrow a look', () => {
	const pages = {
		paper: { bgSecondary: '#f6f1e6', bgTertiary: '#ebe3d2', bgPrimary: '#fffaf0', accent: '#8a5a1c' },
		night: { bgSecondary: '#101418', bgTertiary: '#1a2026', bgPrimary: '#0a0d10', accent: '#7fc8ff' }
	};

	test('its words stay readable over the picture, whatever the colors', () => {
		for (const { id, look } of Object.values(THEMES)) {
			if (!look) continue;
			for (const [name, colors] of Object.entries(pages)) {
				const theme = buildCustomTheme({ base: id, colors: { ...colors, ...readableText(colors.bgSecondary), accentHex: colors.accent } });
				expect(theme.look, id).toBeDefined();
				const roles = deriveRoles(theme);
				for (const [surface, share] of [['--w-bg2', theme.look!.side], ['--w-bg', theme.look!.stage]] as const) {
					for (const tone of theme.look!.scene) {
						const behind = mixHex(tone, toHex(roles[surface])!, share);
						for (const word of ['--w-text', '--w-mute', '--w-faint', '--w-accent']) {
							expect(contrastRatio(toHex(roles[word])!, behind), `${id}, ${name}: ${word} on ${surface} over ${tone}`).toBeGreaterThanOrEqual(4.45);
						}
					}
				}
			}
		}
	});

	test('a plain theme, or one that no longer exists, lends nothing', () => {
		for (const base of ['wabi-ink', 'high-contrast', 'gone', undefined]) expect(buildCustomTheme({ base, colors: paper.colors }).look).toBeUndefined();
	});
});

describe('choices that count on every theme', () => {
	test('leave the background somebody set up as it is, and each other', () => {
		themeStore.reset();
		themeStore.load({ theme_id: 'light', theme_ambient: { ...own } });
		setScenery('plain');
		setAmbientState({ crtDistortion: 0.4 });
		expect(get(themeStore).themeAmbient).toEqual({ ...own, state: { scenery: 'plain', crtDistortion: 0.4 } });
		themeStore.reset();
	});

	test('an older "None" becomes Still or Moving with the theme’s background back', () => {
		themeStore.reset();
		themeStore.load({ theme_id: 'matrix', theme_ambient: { effect: 'none', intensity: 1, size: 1, speed: 1, themeId: 'matrix' } });
		setScenery('moving');
		expect(overrideApplies(THEMES.matrix, get(themeStore).themeAmbient)).toBe(false);
		expect(sceneryFor(THEMES.matrix, get(themeStore).themeAmbient)).toBe('moving');
		themeStore.reset();
	});
});

test('a save carries the whole record, because the server replaces it whole', () => {
	const ambient = { effect: 'rain', intensity: 1, size: 1, speed: 1 };
	expect(themeRecord({
		themeId: 'light', customTheme: null, isLoading: false, error: null, themeAmbient: ambient,
		uniformFontEnabled: true, uniformFontFamily: 'Georgia', uniformFontSize: '1em', uniformFontWeight: '600', uniformFontStyle: 'normal'
	})).toEqual({
		theme_id: 'light', custom_theme: null, theme_ambient: ambient,
		uniform_font_enabled: 1, uniform_font_family: 'Georgia', uniform_font_size: '1em', uniform_font_weight: '600', uniform_font_style: 'normal'
	});
});

test('a picture an older version kept inside the theme goes when somebody removes it; the theme stays on', () => {
	themeStore.setCustomTheme({ ...paper, backgroundImage: { url: '/uploads/old.png' } } as CustomTheme);
	expect(resolveEffectiveBackgroundImage(null, wornCustomTheme(get(themeStore)))?.url).toBe('/uploads/old.png');
	themeStore.dropCustomBackground();
	expect(resolveEffectiveBackgroundImage(null, wornCustomTheme(get(themeStore)))).toBeNull();
	expect(get(themeStore)).toMatchObject({ themeId: 'custom', customTheme: paper });
	themeStore.reset();
});
