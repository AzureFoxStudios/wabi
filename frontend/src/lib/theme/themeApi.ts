/**
 * Theme API Client
 * Handles communication with backend theme endpoints
 */

import type { BackgroundImage, ThemePreferences } from '../../types/theme';
import { DEFAULT_THEME_ID } from './themeTypes';
import { getServerUrl } from '../serverUrl';
import { authStore } from '../authStore';
import { getAuthToken } from '../authSession';
import { signInIsOver } from '../api/authRefresh';
import { fetchWithTimeout } from '../api/utils';


/** Renews the sign-in when that is all that's wrong, like every other request does. */
function themeRequest(path: string, init: Parameters<typeof fetchWithTimeout>[1]): Promise<Response> {
	const token = getAuthToken();
	return fetchWithTimeout(`${getServerUrl()}/api/user/theme${path}`, {
		...init,
		headers: {
			...(token ? { 'Authorization': `Bearer ${token}` } : {}),
			'Content-Type': 'application/json'
		}
	});
}

/**
 * Theme preferences as returned by GET /api/user/theme.
 * `background_image` is the theme-agnostic top-level setting (applies under
 * any theme); legacy clients may still carry it inside `custom_theme`.
 */
export type ThemePreferencesResponse = ThemePreferences & {
	background_image?: BackgroundImage | null;
};

/** Payload accepted by POST /api/user/theme (snake_case wire shape). */
export type SaveThemePayload = Partial<ThemePreferences> & {
	background_image?: BackgroundImage | null;
};

/**
 * Typed accessor for the theme-agnostic background.
 * Prefers the top-level `background_image`; falls back to the legacy
 * `custom_theme.backgroundImage` (migration read — callers must NOT delete
 * the legacy field, just prefer top-level when present).
 */
export function getBackgroundImageFromPrefs(
	prefs: Partial<ThemePreferencesResponse> | null | undefined
): BackgroundImage | null {
	if (!prefs) return null;
	const top = (prefs as SaveThemePayload).background_image;
	if (top) return top;
	return prefs.custom_theme?.backgroundImage ?? null;
}

/**
 * The server's answer for an account that never picked a theme: its own old default, "dark", with
 * every other field empty. Any theme saved from this app also carries theme_ambient, and one set
 * from a profile has no font fields, so neither looks like this. Such an account gets Wabi's default.
 */
export function neverChosen(data: Record<string, unknown>): boolean {
	return data.theme_id === 'dark' && !('theme_ambient' in data) && data.custom_theme === null && data.uniform_font_enabled === 0
		&& ['family', 'size', 'weight', 'style'].every((field) => data[`uniform_font_${field}`] === null);
}

/**
 * Fetch theme preferences from server
 */
export async function fetchThemePreferences(): Promise<ThemePreferencesResponse> {
	const response = await themeRequest('', { method: 'GET', retries: 1 });

	if (!response.ok) {
		let errorText = '';
		try {
			errorText = await response.text();
		} catch (e) {
			errorText = 'Could not read error response';
		}


		if (response.status === 401) {
			if (signInIsOver()) authStore.setAuthError('Your session has expired. Please log in again.', 'session_expired');
			throw new Error('Unauthorized - invalid or expired token');
		} else if (response.status >= 500) {
			throw new Error('Server error - theme service unavailable');
		}

		console.warn('[ThemeApi] Fetch failed with status', response.status, ':', errorText);
		throw new Error(`Failed to fetch theme preferences (${response.status}): ${errorText}`);
	}

	let data;
	try {
		data = await response.json();
	} catch (parseError) {
		console.error('[ThemeApi] Failed to parse response JSON:', parseError);
		throw new Error('Server returned invalid JSON');
	}

	return {
		theme_id: neverChosen(data) ? DEFAULT_THEME_ID : data.theme_id,
		custom_theme: data.custom_theme,
		uniform_font_enabled: data.uniform_font_enabled,
		uniform_font_family: data.uniform_font_family,
		uniform_font_size: data.uniform_font_size,
		uniform_font_weight: data.uniform_font_weight,
		uniform_font_style: data.uniform_font_style,
		theme_ambient: data.theme_ambient ?? null,
		background_image: data.background_image ?? null,
		updated_at: data.updated_at
	};
}

/**
 * Save theme preferences to server.
 * Backward compatible: existing callers pass a single `prefs` object.
 * To persist the theme-agnostic background WITHOUT touching theme_id /
 * custom_theme, either pass `{ background_image: {...} }` inside `prefs`
 * or use the optional second argument:
 * `saveThemePreferences({}, bg)` / `saveThemePreferences({}, null)` (clear).
 */
export async function saveThemePreferences(
	prefs: SaveThemePayload,
	backgroundImage?: BackgroundImage | null
): Promise<void> {
	const body: SaveThemePayload =
		backgroundImage !== undefined ? { ...prefs, background_image: backgroundImage } : { ...prefs };
	const response = await themeRequest('', { method: 'POST', body: JSON.stringify(body) });

	if (!response.ok) {
		let errorText = '';
		try {
			errorText = await response.text();
		} catch (e) {
			errorText = 'Could not read error response';
		}

		if (response.status === 401) {
			if (signInIsOver()) authStore.setAuthError('Your session has expired. Please log in again.', 'session_expired');
			throw new Error('Unauthorized - invalid or expired token');
		}

		// Try to parse JSON error response
		let errorData;
		try {
			errorData = JSON.parse(errorText);
		} catch (e) {
			errorData = { error: errorText };
		}

		// An invitation needs this file too, and never these words: they come when something was refused.
		const limit = await import('../limitRefusal').then(({ limitRefusalText }) => limitRefusalText(errorData), () => null);
		if (limit) throw new Error(limit);
		if (response.status >= 500) {
			throw new Error('Server error - theme service unavailable');
		}

		console.error('[ThemeApi] Save failed with status', response.status, ':', errorText);

		throw new Error(errorData.error || `Failed to save theme preferences (${response.status})`);
	}
}

/**
 * Reset theme preferences to default
 */
export async function resetThemePreferences(): Promise<void> {
	const response = await themeRequest('/reset', { method: 'POST' });

	if (!response.ok) {
		if (response.status === 401) {
			throw new Error('Unauthorized');
		}
		throw new Error('Failed to reset theme preferences');
	}
}

function defaultThemePreferences(): ThemePreferences {
	return {
		theme_id: DEFAULT_THEME_ID,
		custom_theme: null,
		uniform_font_enabled: 0,
		uniform_font_family: null,
		uniform_font_size: null,
		uniform_font_weight: null,
		uniform_font_style: null,
		theme_ambient: null,
		updated_at: undefined
	};
}

/**
 * Theme API object for convenience imports
 */
export const themeApi = {
	fetchThemePreferences,
	saveThemePreferences,
	resetThemePreferences
};
