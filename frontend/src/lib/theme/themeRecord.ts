/**
 * The theme record. The server keeps one per account and replaces it whole, so every save sends all
 * of it: a save that named only the theme used to drop the shared name font and the moving background.
 */
import { get } from 'svelte/store';
import type { ThemePreferences } from '../../types/theme';
import { authSessionGeneration, getAuthToken } from '../authSession';
import { fetchThemePreferences, saveThemePreferences } from './themeApi';
import { saveThemeToLocalStorage } from './themeManager';
import { backgroundImageSetting, loadBackgroundImageSetting, themeStore, type ThemeState } from './themeStore';

export function themeRecord(state: ThemeState): ThemePreferences {
	return {
		theme_id: state.themeId,
		custom_theme: state.customTheme,
		uniform_font_enabled: state.uniformFontEnabled ? 1 : 0,
		uniform_font_family: state.uniformFontFamily,
		uniform_font_size: state.uniformFontSize,
		uniform_font_weight: state.uniformFontWeight,
		uniform_font_style: state.uniformFontStyle,
		theme_ambient: state.themeAmbient
	};
}

/** What the page shows while the account's own record is not here: the last look of this device. Else null. */
let shownMeanwhile: ThemePreferences | null = null;

export function waitForAccountTheme(): void { shownMeanwhile = themeRecord(get(themeStore)); }
export function accountThemeIsHere(): void { shownMeanwhile = null; }

/** `own` with what somebody has changed on this page since `shown`. */
function withChanges<T extends ThemePreferences>(own: T, shown: ThemePreferences): T {
	return { ...own, ...Object.fromEntries(Object.entries(themeRecord(get(themeStore)))
		.filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(shown[field as keyof ThemePreferences]))) };
}

/** The account's own record has arrived. What was changed while it was on its way stays, and is saved by whoever changed it. */
export function withChangesMeanwhile<T extends ThemePreferences>(own: T): T {
	return shownMeanwhile ? withChanges(own, shownMeanwhile) : own;
}

/** Puts what somebody has changed since then on top of the account's own record. False: they signed out meanwhile. */
async function changeAccountTheme(shown: ThemePreferences): Promise<boolean> {
	const session = authSessionGeneration();
	const own = await fetchThemePreferences();
	if (authSessionGeneration() !== session) return false;
	const look = withChanges(own, shown);
	accountThemeIsHere();
	themeStore.load(look as Parameters<typeof themeStore.load>[0]);
	loadBackgroundImageSetting(own.background_image ?? null);
	return true;
}

/** Saves what is on screen now: to the account when signed in, else to this browser. */
export async function saveThemeRecord(): Promise<void> {
	if (shownMeanwhile && getAuthToken()) {
		// Without a line it still applies on this device.
		const now = get(themeStore);
		saveThemeToLocalStorage(now.themeId, now.customTheme, get(backgroundImageSetting), themeRecord(now));
		if (!(await changeAccountTheme(shownMeanwhile))) return;
	}
	const state = get(themeStore);
	const record = themeRecord(state);
	saveThemeToLocalStorage(state.themeId, state.customTheme, get(backgroundImageSetting), record);
	if (getAuthToken()) await saveThemePreferences(record);
}

let timer: ReturnType<typeof setTimeout> | null = null;
let failed: ((error: unknown) => void) | undefined;

function flush(): void {
	timer = null;
	saveThemeRecord().catch((error) => failed?.(error));
}

/** Saves once the slider has rested. Leaving the page sends a waiting save at once (`saveThemeNow`). */
export function saveThemeSoon(onFailed?: (error: unknown) => void): void {
	failed = onFailed;
	if (timer) clearTimeout(timer);
	timer = setTimeout(flush, 500);
}

export function saveThemeNow(): void {
	if (!timer) return;
	clearTimeout(timer);
	flush();
}
