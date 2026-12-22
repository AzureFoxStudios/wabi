import { describe, expect, test } from 'bun:test';
import { ambientFor } from './ambientOverride';
import { buildCustomTheme, readableText, readsWell } from './customTheme';
import { gradientOf, panelColorCss, readGradient } from './panelColors';
import { contrastRatio, deriveRoles, luminance } from './roles';
import { themeRecord } from './themeRecord';
import { THEMES } from './themes';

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
