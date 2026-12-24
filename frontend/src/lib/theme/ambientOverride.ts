/**
 * Which moving background is on screen: the theme's own, or the one this person set up.
 * A saved background belongs to the theme it was made on, unless it was set for every theme.
 */
import type { ThemeAmbientOverride } from '../../types/theme';
import type { Theme } from './themeTypes';

export function ambientFor(theme: Theme, saved: ThemeAmbientOverride | null | undefined): Theme['ambient'] {
	const own = theme.ambient;
	if (!saved) return own;
	const ownEffect = own?.effect ?? 'none';
	// Saves made before the theme was recorded only counted when they named the theme's own effect.
	const applies = saved.globalOverride || (saved.themeId ? saved.themeId === theme.id : saved.effect === ownEffect);
	if (!applies) return own;
	if (!saved.effect || saved.effect === 'none') return undefined;
	return {
		...own,
		effect: saved.effect,
		color: saved.color ?? own?.color,
		color2: saved.color2 ?? own?.color2,
		color3: saved.color3 ?? own?.color3,
		intensity: saved.intensity,
		size: saved.size,
		speed: saved.speed
	} as Theme['ambient'];
}
