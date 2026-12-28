/**
 * A profile wearing a theme of its own, whatever its visitor wears. The theme's roles, paints and title face
 * are written onto the profile's own element (`.w-wears`), where its corners and material find them:
 * styles/character.css and styles/looks/ name that class next to `:root`. Nothing here touches <html>.
 */
import { BASE_SERIF, isLook, loadLook, LOOKS } from '$lib/theme/looks';
import { characterFor, deriveRoles, isLightTheme } from '$lib/theme/roles';
import { THEMES } from '$lib/theme/themes';
import type { Theme } from '$lib/theme/themeTypes';

/** The theme behind an id from somebody's page; null for one this app does not have. */
export function wornTheme(look: string | null | undefined): Theme | null {
	return look && Object.hasOwn(THEMES, look) ? THEMES[look] : null;
}

/** Paper of the picture frames, on every profile: a print has a cream edge whatever the theme. */
export const PAPER = '--pp-paper:#fbf7ee;';

/** Inline style of the element. Every value comes from the theme, none from the person. */
export function wearStyle(theme: Theme | null): string {
	if (!theme) return '';
	const character = characterFor(theme);
	const lines = Object.entries(deriveRoles(theme)).map(([name, value]) => `${name}:${value}`);
	lines.push(`--w-serif:${isLook(character) ? LOOKS[character].serif : BASE_SERIF}`);
	if (theme.look) {
		lines.push(`--k-side:${Math.round(theme.look.side * 100)}%`, `--k-stage:${Math.round(theme.look.stage * 100)}%`);
		theme.look.paints.forEach((paint, index) => lines.push(`--k-${index + 1}:${paint}`));
	}
	return `${lines.join(';')};`;
}

/** Attributes the stylesheets go by. */
export function wearAttributes(theme: Theme | null): Record<string, string> {
	if (!theme) return {};
	const character = characterFor(theme);
	return { 'data-char': character, 'data-mode': isLightTheme(theme) ? 'light' : 'dark', ...(theme.look ? { 'data-look': character } : {}) };
}

/** Fetches the picture, face and material; the colors stand without them. */
export function dress(theme: Theme | null): void {
	if (theme) void loadLook(characterFor(theme));
}
