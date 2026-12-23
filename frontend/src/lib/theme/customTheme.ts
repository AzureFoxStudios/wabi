/**
 * A custom theme is six choices: the page, raised surfaces, field wells, text, quiet text and the accent.
 * Everything else (hover steps, rgb triples, the seal, lines) is derived the way a built-in theme derives
 * it, so a paper-white custom page never keeps the dark field wells of the default theme.
 */
import type { CustomTheme } from '../../types/theme';
import { buildTheme } from './buildTokens';
import { DEFAULT_PALETTE } from './palettes';
import { contrastRatio, mixHex, readableOn, toHex } from './roles';
import type { Theme } from './themeTypes';

export function buildCustomTheme(custom: CustomTheme | null | undefined): Theme {
	const chosen = custom?.colors ?? {};
	const hex = (value: string | undefined, fallback: string) => (value && toHex(value)) || fallback;
	const page = hex(chosen.bgSecondary, DEFAULT_PALETTE.bgBase);
	const accent = hex(chosen.accentHex ?? chosen.accent, DEFAULT_PALETTE.accent);
	const text = hex(chosen.textPrimary, DEFAULT_PALETTE.textPrimary);
	const built = buildTheme({
		...DEFAULT_PALETTE,
		id: 'custom',
		name: 'Custom',
		bgBase: page,
		bgRaised: hex(chosen.bgTertiary, DEFAULT_PALETTE.bgRaised),
		// Older saves may hold a gradient here; a well a little darker than the page stands in for it.
		bgSunken: hex(chosen.bgPrimary, mixHex(page, '#000000', 0.12)),
		textPrimary: text,
		textSecondary: hex(chosen.textSecondary, mixHex(text, page, 0.25)),
		textMuted: hex(chosen.textTertiary, mixHex(text, page, 0.42)),
		accent,
		// The same color twice: the chosen accent draws the lines, and the seal is picked to stand apart from it.
		accentSecondary: accent
	});
	const extra = Object.fromEntries(Object.entries(chosen).filter(([, value]) => typeof value === 'string' && value));
	return {
		...built,
		description: '',
		colors: { ...built.colors, ...extra, accentSecondaryHex: accent },
		gradients: { ...built.gradients, ...(custom?.gradients ?? {}) } as Theme['gradients']
	};
}

/** Text that can be read on a page color, with its quiet step. */
export function readableText(page: string): { textPrimary: string; textSecondary: string; textTertiary: string } {
	const text = readableOn(page);
	return { textPrimary: text, textSecondary: mixHex(text, page, 0.25), textTertiary: mixHex(text, page, 0.42) };
}

/** WCAG AA for running text. */
export const readsWell = (text: string, page: string): boolean => contrastRatio(text, page) >= 4.5;
