/**
 * What is behind the panels: the theme's own scenery and moving background, or what this person made of it.
 *
 * Two choices, kept apart. How much of it there is (`Scenery`) counts on every theme. Which background
 * drifts, in which colors, belongs to the theme it was set up on, unless it was set for every theme.
 */
import type { ThemeAmbientOverride } from '../../types/theme';
import type { Theme } from './themeTypes';

/** Moving: the picture and its background drift. Still: the picture, holding still. Plain: one flat color. */
export type Scenery = 'moving' | 'still' | 'plain';
export const SCENERIES: readonly Scenery[] = ['moving', 'still', 'plain'];

/** A saved record that says nothing about the background itself, only `state` (scenery, the old monitor). */
export const NO_OVERRIDE: ThemeAmbientOverride = { effect: '', intensity: 0, size: 1, speed: 1 };

const ownEffect = (theme: Theme) => theme.ambient?.effect ?? 'none';

/** Whether the saved background is the one this theme shows. */
export function overrideApplies(theme: Theme, saved: ThemeAmbientOverride | null | undefined): saved is ThemeAmbientOverride {
	if (!saved?.effect) return false;
	// Saves made before the theme was recorded only counted when they named the theme's own effect.
	return Boolean(saved.globalOverride) || (saved.themeId ? saved.themeId === theme.id : saved.effect === ownEffect(theme));
}

export function sceneryFor(theme: Theme, saved: ThemeAmbientOverride | null | undefined): Scenery {
	const chosen = saved?.state?.scenery;
	if (SCENERIES.includes(chosen as Scenery)) return chosen as Scenery;
	// Before this could be chosen, "None" was the only way to ask a theme that moves to stop.
	return overrideApplies(theme, saved) && saved.effect === 'none' && ownEffect(theme) !== 'none' ? 'still' : 'moving';
}

const FIELDS = ['effect', 'color', 'color2', 'color3', 'intensity', 'size', 'speed'] as const;

export function ambientFor(theme: Theme, saved: ThemeAmbientOverride | null | undefined): Theme['ambient'] {
	const own = theme.ambient;
	if (!overrideApplies(theme, saved)) return own;
	if (saved.effect === 'none') return ownEffect(theme) === 'none' ? own : undefined;
	const next = {
		...own,
		effect: saved.effect,
		color: saved.color ?? own?.color,
		color2: saved.color2 ?? own?.color2,
		color3: saved.color3 ?? own?.color3,
		intensity: saved.intensity,
		size: saved.size,
		speed: saved.speed
	} as NonNullable<Theme['ambient']>;
	// The old monitor used to save a copy of the theme's own background beside its value. A copy changes nothing.
	return own && FIELDS.every((field) => own[field] === undefined || own[field] === next[field]) ? own : next;
}

/**
 * The theme as it is worn. A look lets its side columns through as far as its own scenery allows
 * (`look.side`); a background somebody else picked can be any color, so the columns become as solid as the stage.
 */
export function dressTheme(theme: Theme, ambient: Theme['ambient'], scenery: Scenery = 'moving'): Theme {
	const { look } = theme;
	if (scenery !== 'moving') {
		if (!look && ownEffect({ ...theme, ambient }) === 'none') return theme;
		return { ...theme, ambient: undefined, look: look && { ...look, still: true, plain: scenery === 'plain' } };
	}
	if (ambient === theme.ambient) return theme;
	return { ...theme, ambient, look: look && ambient ? { ...look, side: Math.max(look.side, look.stage) } : look };
}
