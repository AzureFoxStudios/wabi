/**
 * Choosing a moving background. Settings › Appearance and the /appearance command both go through
 * here, so a background chosen by typing is the same record as one chosen on the page.
 */
import { get } from 'svelte/store';
import { toHex } from '$lib/theme/roles';
import { currentTheme, themeStore } from '$lib/theme/themeStore';
import type { Theme } from '$lib/theme/themes';
import type { ThemeAmbientOverride } from '../../types/theme';
import { effectsRegistry } from './registry';

const hex = (value: string | undefined, fallback: string) => (value && toHex(value)) || fallback;

/** The moving background on screen, with a value for everything that can be tuned. */
export function ambientValues(theme: Theme) {
	const ambient = theme.ambient;
	return {
		effect: (ambient?.effect ?? 'none') as string,
		color: hex(ambient?.color, hex(theme.colors.accentHex, '#d2a24c')),
		color2: hex(ambient?.color2, '#006bb4'),
		color3: hex(ambient?.color3, '#162325'),
		intensity: ambient?.intensity ?? 0.3,
		size: ambient?.size ?? 1,
		speed: ambient?.speed ?? 1
	};
}

/** Changes what is on screen. Saving is the caller's. */
export function changeAmbient(patch: Partial<ThemeAmbientOverride>): void {
	const saved = get(themeStore).themeAmbient;
	const theme = get(currentTheme);
	themeStore.setThemeAmbient({
		...ambientValues(theme),
		themeId: theme.id,
		globalOverride: Boolean(saved?.globalOverride),
		...patch,
		// The old monitor is kept in the same record. "None" here means nothing drifts; the picture still moves.
		state: { ...saved?.state, scenery: 'moving', ...patch.state }
	});
}

/** Another background starts from its own colors and pace; with 'none' nothing drifts. */
export function chooseAmbient(id: string): void {
	changeAmbient({ ...(effectsRegistry.get(id)?.defaultConfig ?? {}), effect: id });
}
