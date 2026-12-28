/**
 * A custom theme is six colors: the page, raised surfaces, field wells, text, quiet text and the accent.
 * Everything else (hover steps, rgb triples, the seal, lines) is derived the way a built-in theme derives
 * it, so a paper-white custom page never keeps the dark field wells of the default theme.
 *
 * It can also borrow the look of a built-in theme (`base`): its corners, title face, scenery and movement.
 * The look's own paints are swapped for the chosen colors, and its panels are made as solid as the chosen
 * text needs to stay readable over that scenery.
 */
import type { CustomTheme } from '../../types/theme';
import { buildTheme, type BasePalette } from './buildTokens';
import { ALL_PALETTES, DEFAULT_PALETTE } from './palettes';
import { contrastRatio, deriveRoles, mixHex, readableOn, toHex } from './roles';
import type { Theme, ThemeLook } from './themeTypes';

/** The built-in theme whose look a custom one wears; none for a plain one, or for a theme that is gone. */
export const basePalette = (custom: CustomTheme | null | undefined): BasePalette | undefined => ALL_PALETTES.find((palette) => palette.id === custom?.base);

export function buildCustomTheme(custom: CustomTheme | null | undefined): Theme {
	const chosen = custom?.colors ?? {};
	const base = basePalette(custom);
	const hex = (value: string | undefined, fallback: string) => (value && toHex(value)) || fallback;
	const page = hex(chosen.bgSecondary, DEFAULT_PALETTE.bgBase);
	const accent = hex(chosen.accentHex ?? chosen.accent, DEFAULT_PALETTE.accent);
	const text = hex(chosen.textPrimary, DEFAULT_PALETTE.textPrimary);
	const palette: BasePalette = {
		...DEFAULT_PALETTE,
		...(base && { character: base.character, ambient: base.ambient }),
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
	};
	const built = buildTheme(palette);
	const extra = Object.fromEntries(Object.entries(chosen).filter(([, value]) => typeof value === 'string' && value));
	const theme: Theme = {
		...built,
		description: '',
		colors: { ...built.colors, ...extra, accentSecondaryHex: accent },
		gradients: { ...built.gradients, ...(custom?.gradients ?? {}) } as Theme['gradients']
	};
	return base?.look ? { ...theme, look: borrowLook(base, palette, theme) } : theme;
}

function distance(a: string, b: string): number {
	const parts = (color: string) => [1, 3, 5].map((at) => parseInt((toHex(color) ?? '#000000').slice(at, at + 2), 16));
	const [from, to] = [parts(a), parts(b)];
	return from.reduce((sum, value, i) => sum + (value - to[i]) ** 2, 0);
}

function borrowLook(base: BasePalette, mine: BasePalette, theme: Theme): ThemeLook {
	const look = base.look!;
	const swaps = (['bgBase', 'bgRaised', 'bgSunken', 'textPrimary', 'accent', 'accentSecondary'] as const).map((key) => [base[key], mine[key]]);
	const mineFor = (paint: string) => swaps.reduce((best, swap) => (distance(paint, swap[0]) < distance(paint, best[0]) ? swap : best))[1];

	const roles = deriveRoles(theme);
	const words = ['--w-text', '--w-mute', '--w-faint', '--w-accent'].map((role) => toHex(roles[role])!);
	// The marks that drift across the picture count as part of it.
	const drift = base.ambient && base.ambient.effect !== 'none' && base.ambient.color ? look.scene.map((tone) => mixHex(tone, base.ambient!.color!, 0.75)) : [];
	const solid = (surface: string, from: number) => {
		for (let share = from; share < 1; share += 0.02) {
			if ([...look.scene, ...drift].every((tone) => words.every((word) => contrastRatio(word, mixHex(tone, toHex(roles[surface])!, share)) >= 4.5))) return share;
		}
		return 1;
	};
	return { ...look, paints: look.paints.map(mineFor), side: solid('--w-bg2', look.side), stage: solid('--w-bg', look.stage) };
}

/** Text that can be read on a page color, with its quiet step. */
export function readableText(page: string): { textPrimary: string; textSecondary: string; textTertiary: string } {
	const text = readableOn(page);
	return { textPrimary: text, textSecondary: mixHex(text, page, 0.25), textTertiary: mixHex(text, page, 0.42) };
}

/** WCAG AA for running text. */
export const readsWell = (text: string, page: string): boolean => contrastRatio(text, page) >= 4.5;
