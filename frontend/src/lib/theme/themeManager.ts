/**
 * Theme Manager
 * Applies theme to the DOM by setting CSS custom properties
 * Sets BOTH legacy tokens (--bg-primary) AND semantic tokens (--surface-app)
 * for smooth migration. Once all components use semantic tokens, legacy layer
 * can be removed.
 */
import { shownUrl } from '../fileLinks/uploadLinkStore';

import type { Theme } from './themes';
import { applyRoles } from './roles';
import type { BackgroundImage, CustomTheme } from '../../types/theme';
import { applyAccessibilitySettings, getStoredAccessibilitySettings } from '../accessibility';

/**
 * Resolve the effective chat background for any theme.
 * Prefers the theme-agnostic top-level setting when present; falls back to
 * the legacy `custom_theme.backgroundImage` (migration read — never deletes
 * the legacy field). A background therefore applies on preset themes too.
 */
export function resolveThemeBackground(
	topLevel: BackgroundImage | null | undefined,
	customTheme?: CustomTheme | null
): BackgroundImage | undefined {
	if (topLevel) return topLevel;
	return customTheme?.backgroundImage;
}

/**
 * Apply only the background-image CSS custom properties. Extracted from
 * applyTheme so the background image can be re-applied live when the user
 * changes it in the theme editor — setCustomTheme updates the store but the
 * DOM vars otherwise stay stale until reload.
 */
export function applyBackgroundImageVars(backgroundImage?: BackgroundImage): void {
	const root = document.documentElement;
	if (backgroundImage) {
		root.style.setProperty('--background-image-url', `url('${shownUrl(backgroundImage.url)}')`);
		root.style.setProperty('--background-image-opacity', String(backgroundImage.opacity ?? 0.3));
		root.style.setProperty('--background-image-blur', `${backgroundImage.blur ?? 0}px`);
		root.style.setProperty('--background-image-size', backgroundImage.size ?? 'cover');
		root.style.setProperty('--background-image-position', backgroundImage.position ?? 'center');
		root.style.setProperty('--background-image-repeat', backgroundImage.repeat ?? 'no-repeat');
		root.style.setProperty('--background-image-blend', backgroundImage.blend ?? 'overlay');
	} else {
		root.style.setProperty('--background-image-url', 'none');
		root.style.setProperty('--background-image-opacity', '1');
		root.style.setProperty('--background-image-blur', '0px');
		root.style.setProperty('--background-image-size', 'cover');
		root.style.setProperty('--background-image-position', 'center');
		root.style.setProperty('--background-image-repeat', 'no-repeat');
		root.style.setProperty('--background-image-blend', 'normal');
	}
}

/**
 * Convert color name from camelCase to kebab-case CSS variable name
 * Example: bgPrimary -> --bg-primary
 */
function toKebabCase(str: string): string {
	return str.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

/**
 * Legacy token map: old --color-* namespace -> runtime value from Theme
 * Ensures components still using --color-accent-primary get the right value.
 */
const LEGACY_COLOR_MAP: Record<string, keyof Theme['colors']> = {
	'--color-background-primary': 'bgSecondary',
	'--color-background-secondary': 'bgTertiary',
	'--color-background-tertiary': 'bgHover',
	'--color-text-primary': 'textPrimary',
	'--color-text-secondary': 'textSecondary',
	'--color-text-tertiary': 'textTertiary',
	'--color-accent-primary': 'accentHex',
	'--color-accent-secondary': 'accentSecondaryHex', // solid color (NOT gradient) for color/border contexts
	'--color-status-success': 'colorSuccess',
	'--color-status-warning': 'colorWarning',
	'--color-status-danger': 'colorDanger',
	'--color-status-info': 'colorInfo',
	'--color-status-neutral': 'statusOffline',
};

/**
 * Semantic token map: new --surface-app namespace -> runtime value from Theme
 * Sets the semantic layer so components using tokens.css get correct values.
 */
const SEMANTIC_MAP: Record<string, string> = {
	'--surface-app': '--bg-primary',
	'--surface-base': '--bg-secondary',
	'--surface-raised': '--bg-tertiary',
	'--surface-sunken': '--modal-bg',
	'--surface-sidebar': '--bg-secondary',
	'--surface-chat': '--bg-primary',
	'--surface-message': '--bg-tertiary',
	'--surface-modal': '--modal-bg',
	'--surface-card': '--bg-tertiary',
	'--surface-popover': '--bg-secondary',
	'--surface-tooltip': '--modal-bg',
	'--surface-input': '--bg-secondary',
	'--surface-button': '--bg-tertiary',
	'--surface-hover': '--bg-hover',
	'--surface-active': '--modal-bg',
	'--surface-selected': '--accent',
	'--surface-overlay': '--modal-overlay',
	'--surface-scrollbar': '--gradient-scrollbar',
	'--surface-elevated': '--bg-tertiary',
	'--surface-panel': '--bg-secondary',
	'--text-heading': '--text-primary',
	'--text-body': '--text-primary',
	'--text-muted': '--text-tertiary',
	'--text-placeholder': '--text-tertiary',
	'--text-link': '--accent',
	'--text-inverse': '--bg-sunken', // will resolve via var() in tokens.css
	'--text-danger': '--color-danger',
	'--text-warning': '--color-warning',
	'--text-success': '--color-success',
	'--text-info': '--color-info',
	'--border-subtle': '--border',
	'--border-focus': '--accent',
	'--accent-primary': '--accent',
	'--accent-secondary': '--color-accent-secondary',
	'--accent-primary-color': '--color-accent-primary',
	'--accent-secondary-color': '--color-accent-secondary',
	'--accent-gradient': '--gradient-accent',
	'--accent-glow': '--accent-rgb',

	// RGB aliases — enable rgba() to track theme changes.
	// NOTE: the *_Rgb keys themselves (--text-secondary-rgb, --text-inverse-rgb,
	// --color-{success,info,warning,danger}-rgb, --border-rgb) are set directly
	// in step 1 from theme.colors, so they must NOT be aliased to themselves.
	'--surface-app-rgb': '--bg-primary-rgb',
	'--surface-base-rgb': '--bg-secondary-rgb',
	'--surface-raised-rgb': '--bg-tertiary-rgb',
	'--text-heading-rgb': '--text-primary-rgb',
	'--text-muted-rgb': '--text-tertiary-rgb',
	'--accent-primary-rgb': '--accent-rgb',

	// NOTE: self-referencing entries removed (e.g. '--text-secondary': '--text-secondary',
	// '--accent-hover': '--accent-hover', '--status-*': '--status-*', '--color-*': '--color-*').
	// Those tokens are set correctly in step 1 from theme.colors and should not be aliased
	// to themselves, which previously made them resolve to the initial value (empty).
};
/**
 * Apply a theme to the document root.
 * Sets legacy, color-namespace, and semantic tokens.
 */
export function applyTheme(theme: Theme, backgroundImage?: BackgroundImage, uniformFontSettings?: {
	enabled: boolean;
	family: string;
	size: string;
	weight: string;
	style: string;
}): void {
	const root = document.documentElement;

	// === 1. Apply core color variables (legacy --bg-primary etc.) ===
	Object.entries(theme.colors).forEach(([key, value]) => {
		const cssVarName = `--${toKebabCase(key)}`;
		root.style.setProperty(cssVarName, value);
	});

	// === 2. Apply gradient variables (legacy --gradient-primary etc.) ===
	Object.entries(theme.gradients).forEach(([key, value]) => {
		const cssVarName = `--gradient-${toKebabCase(key)}`;
		root.style.setProperty(cssVarName, value);
	});

	// === 3. Bridge legacy --color-* namespace (components still using it) ===
	Object.entries(LEGACY_COLOR_MAP).forEach(([cssVar, themeKey]) => {
		const value = theme.colors[themeKey];
		if (value !== undefined) {
			root.style.setProperty(cssVar, value);
		}
	});

	// === 4. Set semantic aliases (components using tokens.css) ===
	Object.entries(SEMANTIC_MAP).forEach(([semanticVar, sourceVar]) => {
		const computed = getComputedStyle(root).getPropertyValue(sourceVar).trim();
		if (computed) {
			root.style.setProperty(semanticVar, `var(${sourceVar})`);
		}
	});

	// === 5. Apply background image variables ===
	applyBackgroundImageVars(backgroundImage);

	// === 6. Apply uniform font settings ===
	if (uniformFontSettings?.enabled) {
		root.style.setProperty(
			'--uniform-font-family',
			uniformFontSettings.family === 'inherit' ? 'inherit' : `${uniformFontSettings.family}, var(--w-sans)`
		);
		root.style.setProperty('--uniform-font-size', uniformFontSettings.size);
		root.style.setProperty('--uniform-font-weight', uniformFontSettings.weight);
		root.style.setProperty('--uniform-font-style', uniformFontSettings.style);
	} else {
		root.style.setProperty('--uniform-font-family', 'inherit');
		root.style.setProperty('--uniform-font-size', 'inherit');
		root.style.setProperty('--uniform-font-weight', 'inherit');
		root.style.setProperty('--uniform-font-style', 'inherit');
	}

	// === 7. Ambient effect CSS variables ===
	const ambient = theme.ambient;
	if (ambient) {
		root.style.setProperty('--bg-effect-effect', ambient.effect);
		root.style.setProperty('--bg-effect-color', ambient.color || theme.colors.accentHex);
		root.style.setProperty('--bg-effect-color2', ambient.color2 || theme.colors.accentSecondaryHex);
		root.style.setProperty('--bg-effect-color3', ambient.color3 || theme.colors.modalBg);
		root.style.setProperty('--bg-effect-intensity', String(ambient.intensity ?? 0.3));
		root.style.setProperty('--bg-effect-size', String(ambient.size ?? 1));
		root.style.setProperty('--bg-effect-speed', String(ambient.speed ?? 1));
	} else {
		root.style.setProperty('--bg-effect-effect', 'none');
		root.style.setProperty('--bg-effect-color', theme.colors.accentHex);
		root.style.setProperty('--bg-effect-color2', theme.colors.accentSecondaryHex);
		root.style.setProperty('--bg-effect-color3', theme.colors.modalBg);
		root.style.setProperty('--bg-effect-intensity', '0');
		root.style.setProperty('--bg-effect-size', '1');
		root.style.setProperty('--bg-effect-speed', '1');
	}

	// === 7b. Frosted-glass surfaces (driven by ambient) ===
	// When a theme has a living background, surfaces become translucent + blurred
	// so the ambient canvas reads as a blended backdrop instead of being hidden.
	const hasAmbient = !!ambient && ambient.effect && ambient.effect !== 'none';
	if (hasAmbient) {
		root.style.setProperty('--surface-frost-opacity', String(ambient!.frostOpacity ?? 0.6));
		root.style.setProperty('--surface-frost-blur', `${ambient!.frostBlur ?? 6}px`);
	} else {
		root.style.setProperty('--surface-frost-opacity', '1');
		root.style.setProperty('--surface-frost-blur', '0px');
	}
	// Flag any theme that ships an ambient effect (built-in OR custom) so the
	// frosted-surface CSS can target it without a hardcoded theme-id list.
	root.setAttribute('data-ambient', hasAmbient ? 'true' : 'false');

	// === 8. Theme-reactive PFP banner gradient ===
	root.style.setProperty(
		'--pfp-banner',
		`linear-gradient(135deg, ${theme.colors.accentHex} 0%, ${theme.colors.accentSecondaryHex} 100%)`
	);

	// === 8b. Design roles (--w-*) + character (data-char) ===
	applyRoles(theme, root);

	// === 9. Data attribute + accessibility ===
	root.setAttribute('data-theme', theme.id);
	applyAccessibilitySettings(getStoredAccessibilitySettings());

	console.log(`[ThemeManager] Applied theme: ${theme.name} (${theme.id}) — semantic tokens bridged`);
}

/**
 * Load theme from localStorage (fallback for guests).
 * Also carries the theme-agnostic `background_image` when present so a
 * top-level background paints instantly on boot (any theme).
 */
export function loadThemeFromLocalStorage(): { theme_id: string; custom_theme?: any; background_image?: BackgroundImage | null } | null {
	try {
		const saved = localStorage.getItem('wabi-theme');
		if (!saved) return null;

		return JSON.parse(saved);
	} catch (error) {
		console.error('[ThemeManager] Failed to load theme from localStorage:', error);
		return null;
	}
}

/**
 * Save theme to localStorage (fallback for guests).
 * Optional third arg persists the theme-agnostic background alongside the
 * theme snapshot. Backward compatible — old two-arg callers still work.
 */
export function saveThemeToLocalStorage(themeId: string, customTheme?: any, backgroundImage?: BackgroundImage | null): void {
	try {
		localStorage.setItem('wabi-theme', JSON.stringify({
			theme_id: themeId,
			custom_theme: customTheme || null,
			...(backgroundImage !== undefined ? { background_image: backgroundImage } : {})
		}));
	} catch (error) {
		console.error('[ThemeManager] Failed to save theme to localStorage:', error);
	}
}

/**
 * Clear theme from localStorage
 */
export function clearThemeFromLocalStorage(): void {
	try {
		localStorage.removeItem('wabi-theme');
	} catch (error) {
		console.error('[ThemeManager] Failed to clear theme from localStorage:', error);
	}
}
