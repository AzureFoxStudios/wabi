/**
 * Theme Initialization
 * Loads and applies theme on app startup
 */

import { themeStore, currentTheme, backgroundImageSetting, loadBackgroundImageSetting, wornCustomTheme } from './themeStore';
import { applyTheme, loadThemeFromLocalStorage, saveThemeToLocalStorage, resolveThemeBackground } from './themeManager';
import { applyPanelColors } from './panelColors';
import { fetchThemePreferences, getBackgroundImageFromPrefs } from './themeApi';
import { get } from 'svelte/store';
import { accountThemeIsHere, themeRecord, waitForAccountTheme, withChangesMeanwhile } from './themeRecord';
import { startupMark, startupMeasure } from '$lib/startupProfiler';
import { authSessionGeneration, keyOfAccount } from '$lib/authSession';

/**
 * Paints the document from the stores. The background is theme-agnostic: the independent top-level
 * setting wins, and the older customTheme.backgroundImage still shows for people who never moved.
 */
function applyFromStores(): void {
	const custom = wornCustomTheme(get(themeStore));
	const theme = get(currentTheme);
	const background = resolveThemeBackground(get(backgroundImageSetting), custom);
	applyTheme(theme, background);
	applyPanelColors(custom?.panelColors);
	painted = JSON.stringify([theme, background, custom?.panelColors]);
}

/** What the document was last painted with. */
let painted = '';

/** The stores also hold what is not paint, such as the old monitor's slider: every step of it asks for this. */
function applyChanges(): void {
	const custom = wornCustomTheme(get(themeStore));
	const background = resolveThemeBackground(get(backgroundImageSetting), custom);
	if (JSON.stringify([get(currentTheme), background, custom?.panelColors]) !== painted) applyFromStores();
}

/**
 * Initialize theme system
 * - For registered users: Load from server, fallback to localStorage
 * - For guest users: Load from localStorage
 * - Apply theme to DOM
 */
export async function initializeTheme(isRegistered: boolean = false): Promise<void> {
	startupMark('theme:initialize:start');
	try {
		themeStore.setLoading(true);
		accountThemeIsHere();

		if (isRegistered) {
			// Stale-while-revalidate: paint the last-known theme from localStorage
			// IMMEDIATELY so returning users never stare at an unthemed page while
			// the server roundtrip completes, then reconcile with the server
			// (server remains source of truth and overwrites on arrival).
			const ofAccount = keyOfAccount('wabi-theme');
			const snapshot = (ofAccount && loadThemeFromLocalStorage(ofAccount)) || loadThemeFromLocalStorage();
			if (snapshot) {
				themeStore.load(snapshot);
				// Snapshot may carry a top-level background (new) or only the
				// legacy customTheme.backgroundImage (old) — the applier
				// resolves either way via resolveThemeBackground.
				loadBackgroundImageSetting(snapshot.background_image ?? null);
				applyFromStores();
			}
			waitForAccountTheme();
			try {
				console.log('[Theme] Attempting to load preferences from server (registered user)...');
				startupMark('theme:fetch:start');
				const session = authSessionGeneration();
				const own = await fetchThemePreferences();
				// They signed out meanwhile: this is not the theme of whoever is here now.
				if (authSessionGeneration() !== session) return;
				startupMark('theme:fetch:end');
				startupMeasure('theme:fetch', 'theme:fetch:start', 'theme:fetch:end');
				const prefs = withChangesMeanwhile(own);
				themeStore.load(prefs);
				accountThemeIsHere();
				// Load the theme-agnostic background next to theme prefs.
				// Migration: raw top-level only — legacy customTheme fallback
				// is resolved at apply time, never deleted here.
				loadBackgroundImageSetting(prefs.background_image ?? null);
				// Refresh the local snapshot so the NEXT boot paints instantly.
				// Persist the effective background so top-level art survives
				// even when custom_theme carries no legacy copy.
				saveThemeToLocalStorage(
					prefs.theme_id,
					prefs.custom_theme ?? undefined,
					getBackgroundImageFromPrefs(prefs),
					themeRecord(get(themeStore))
				);
				console.log('[Theme] ✅ Successfully loaded preferences from server:', {
					theme_id: prefs.theme_id,
					uniform_font_enabled: prefs.uniform_font_enabled
				});
			} catch (error) {
				startupMark('theme:fetch:end');
				startupMeasure('theme:fetch', 'theme:fetch:start', 'theme:fetch:end');
				console.warn('[Theme] ❌ Failed to load from server:', error instanceof Error ? error.message : error);
				if (!snapshot) {
					console.log('[Theme] Falling back to localStorage...');
					const localPrefs = loadThemeFromLocalStorage();
					if (localPrefs) {
						themeStore.load(localPrefs);
						loadBackgroundImageSetting(localPrefs.background_image ?? null);
						console.log('[Theme] ✅ Loaded from localStorage fallback:', localPrefs);
					} else {
						console.log('[Theme] No localStorage preferences found, using defaults');
					}
				}
			}
		} else {
			// Guest users: load from localStorage only
			console.log('[Theme] Loading preferences for guest user from localStorage...');
			const localPrefs = loadThemeFromLocalStorage();
			if (localPrefs) {
				themeStore.load(localPrefs);
				loadBackgroundImageSetting(localPrefs.background_image ?? null);
				console.log('[Theme] ✅ Loaded from localStorage:', localPrefs);
			} else {
				console.log('[Theme] No localStorage preferences found for guest, using defaults');
			}
		}

		// Apply the theme to DOM
		applyFromStores();
		themeStore.setLoading(false);
	console.log('[Theme] ✅ Theme initialization complete');
		startupMark('theme:initialize:end');
		startupMeasure('theme:initialize', 'theme:initialize:start', 'theme:initialize:end');
	} catch (error) {
		console.error('[Theme] ❌ Initialization error:', error instanceof Error ? error.message : error);
		themeStore.setError('Failed to initialize theme');

		// Apply default theme as fallback
		applyFromStores();
		startupMark('theme:initialize:end');
		startupMeasure('theme:initialize', 'theme:initialize:start', 'theme:initialize:end');
	}
}

/**
 * Subscribe to theme changes and auto-apply
 * Call this once on app initialization
 */
export function watchThemeChanges(): () => void {
	// currentTheme, not themeStore: a derived store that others already watch (MainLayout does) still holds the
	// previous theme while themeStore's own subscribers run, so every choice showed one step late.
	const unsubTheme = currentTheme.subscribe(applyChanges);
	const unsubBg = backgroundImageSetting.subscribe(applyChanges);
	return () => {
		unsubTheme();
		unsubBg();
	};
}

/**
 * Subscribe to theme store changes and sync to localStorage for guests
 * Call this for guest users
 */
export function syncThemeToLocalStorage(): () => void {
	return themeStore.subscribe((state) => {
		if (!state.isLoading && !state.error) {
			saveThemeToLocalStorage(state.themeId, state.customTheme, get(backgroundImageSetting), themeRecord(state));
		}
	});
}
