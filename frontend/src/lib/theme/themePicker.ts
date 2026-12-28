/**
 * The Settings › Appearance theme picker (design contract §8.9).
 *
 * - Six themes are on show, always with the one that is worn and the one somebody made themselves; the rest
 *   fold out below, in groups named after what a person is looking for.
 * - Each preview is a miniature shell drawn from the theme's own roles (`deriveRoles`), so it
 *   shows that theme's real page, quiet panel, ink, signature, seal and corners rather than
 *   colours picked for the card. The roles are written as inline custom properties on the
 *   preview element, which scopes them to it (they win over the page's inherited roles).
 */
import { BASE_SERIF, isLook, LOOKS } from './looks';
import { characterFor, deriveRoles, isLightTheme } from './roles';
import type { Theme, ThemeCharacter } from './themeTypes';

export type ThemeGroupId = 'simple' | 'night' | 'nature' | 'style' | 'thai';

export interface ThemePickerGroup {
	/** Its name is `settings.appearance.group_<id>` in the locale catalogs. */
	id: ThemeGroupId;
	themes: Theme[];
}

/** In order. themePicker.test.ts checks that every theme is in exactly one group. */
export const THEME_GROUPS: Record<ThemeGroupId, readonly string[]> = {
	simple: ['wabi-ink', 'light', 'high-contrast'],
	night: ['dark', 'blue', 'space', 'warp', 'storm'],
	nature: ['forest', 'sakura', 'ember', 'diamonds', 'synapse'],
	style: ['aero', 'grunge', 'riso', 'joker', 'spire', 'matrix', 'longcat'],
	thai: ['krathong', 'khaoma', 'nganwat']
};

/** On show before anything is folded out: three plain ones, and three that show how far a theme can go. */
export const FRONT_THEME_IDS: readonly string[] = ['wabi-ink', 'light', 'high-contrast', 'aero', 'riso', 'krathong'];

/**
 * The themes on show. The worn one and somebody's own ('custom') take the last places when they are not among
 * the six. The row keeps as it is while both are in it, so trying another theme never takes the last one away.
 */
export function frontThemeIds(shown: readonly string[], worn: string | null, hasOwn: boolean): readonly string[] {
	if (shown.length && (!worn || shown.includes(worn)) && shown.includes('custom') === hasOwn) return shown;
	const last = [...(worn && worn !== 'custom' ? [worn] : []), ...(hasOwn ? ['custom'] : [])];
	const always = last.filter((id) => !FRONT_THEME_IDS.includes(id));
	// The places given up are the last ones that nobody wears.
	const kept = FRONT_THEME_IDS.filter((id) => id !== worn).slice(0, FRONT_THEME_IDS.length - last.length);
	return [...FRONT_THEME_IDS.filter((id) => id === worn || kept.includes(id)), ...always];
}

/**
 * Per-character corner scale and edge width. They mirror styles/character.css (a test keeps the
 * two in step), because a preview has to draw a character other than the one on <html>.
 */
export const CHARACTER_METRICS: Record<ThemeCharacter, { rs: number; bw: number }> = {
	soft: { rs: 1, bw: 1 },
	ink: { rs: 0.7, bw: 1 },
	contrast: { rs: 0.5, bw: 1 },
	pixel: { rs: 0.2, bw: 2 },
	aero: { rs: 1.25, bw: 1 },
	grunge: { rs: 0, bw: 2 },
	riso: { rs: 0.1, bw: 2 },
	krathong: { rs: 1.6, bw: 1 },
	khaoma: { rs: 0.85, bw: 1 },
	nganwat: { rs: 1.1, bw: 2 },
	light: { rs: 1, bw: 1 },
	dark: { rs: 1.3, bw: 1 },
	blue: { rs: 0.25, bw: 1 },
	forest: { rs: 1, bw: 1 },
	ember: { rs: 0.6, bw: 1 },
	sakura: { rs: 1.5, bw: 1 },
	space: { rs: 1.4, bw: 1 },
	spire: { rs: 0.4, bw: 1 },
	matrix: { rs: 0, bw: 1 },
	warp: { rs: 0.4, bw: 1 },
	storm: { rs: 0.3, bw: 1 },
	synapse: { rs: 1.7, bw: 1 },
	longcat: { rs: 1.8, bw: 2 },
	diamonds: { rs: 0.5, bw: 1 }
};

export { BASE_SERIF, PIXEL_SERIF } from './looks';

export function themePickerGroups(themes: Record<string, Theme>): ThemePickerGroup[] {
	return (Object.entries(THEME_GROUPS) as [ThemeGroupId, readonly string[]][]).map(([id, ids]) => ({
		id,
		themes: ids.map((themeId) => themes[themeId]).filter((theme): theme is Theme => Boolean(theme))
	}));
}

/**
 * Inline style for a preview element: the theme's roles plus its character metrics
 * (`--tp-rs` corner scale, `--tp-bw` edge width, and its title face as `--w-serif`).
 * Values are role colours and color-mix() strings from deriveRoles; nothing here is user input.
 */
export function themePreviewStyle(theme: Theme): string {
	const character = characterFor(theme);
	const metrics = CHARACTER_METRICS[character] ?? CHARACTER_METRICS.soft;
	const declarations = Object.entries(deriveRoles(theme)).map(([name, value]) => `${name}: ${value}`);
	declarations.push(`--tp-rs: ${metrics.rs}`, `--tp-bw: ${metrics.bw}px`);
	declarations.push(`--w-serif: ${isLook(character) ? LOOKS[character].serif : BASE_SERIF}`);
	return declarations.join('; ');
}

/** Attributes that describe the previewed theme on its preview element. */
export function themePreviewAttributes(theme: Theme): { 'data-theme': string; 'data-char': ThemeCharacter; 'data-mode': 'light' | 'dark' } {
	return {
		'data-theme': theme.id,
		'data-char': characterFor(theme),
		'data-mode': isLightTheme(theme) ? 'light' : 'dark'
	};
}

/**
 * What choosing a theme in the picker does. A new theme applies at once and is saved after a
 * pause. Choosing the theme already shown does nothing, unless its last save failed: then it
 * saves again, so "choose it again" (or Try again) really retries.
 */
export function themeChoiceAction(chosenId: string, currentId: string, lastSaveFailed: boolean): 'apply' | 'retry' | 'none' {
	if (chosenId !== currentId) return 'apply';
	return lastSaveFailed ? 'retry' : 'none';
}
