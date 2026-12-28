/**
 * Theme Type Definitions
 * Shared types for the theme system
 */

/** Theme applied when nothing is stored (new accounts, signed-out, unknown id). */
export const DEFAULT_THEME_ID = 'wabi-ink';

export interface ThemeColors {
	// Background colors
	bgPrimary: string;
	bgSecondary: string;
	bgTertiary: string;
	bgHover: string;

	// Background RGB variants (for opacity usage)
	bgPrimaryRgb: string;
	bgSecondaryRgb: string;
	bgTertiaryRgb: string;

	// Text colors
	textPrimary: string;
	textSecondary: string;
	textTertiary: string;

	// Text RGB variants
	textPrimaryRgb: string;
	textSecondaryRgb: string;
	textTertiaryRgb: string;

	// Text inverse (for dark-on-light themes)
	textInverseRgb: string;
	textMutedRgb: string;

	// Accent colors
	accent: string;            // Solid accent color (gradients live in ThemeGradients.accent)
	accentHex: string;         // Solid color of accent (palette.accent)
	accentSecondaryHex: string;// Solid color of secondary accent (palette.accentSecondary)
	accentRgb: string;
	accentHover: string;
	textOnAccent: string;      // Readable foreground for solid-accent fills (luminance-derived)

	// UI colors
	uiBgLight: string;
	uiBgLighter: string;
	uiText: string;
	uiTextDark: string;

	// Status colors
	statusOnline: string;
	statusAway: string;
	statusBusy: string;
	statusOffline: string;

	// Semantic colors
	colorSuccess: string;
	colorInfo: string;
	colorWarning: string;
	colorDanger: string;

	// Semantic color RGB variants
	colorSuccessRgb: string;
	colorInfoRgb: string;
	colorWarningRgb: string;
	colorDangerRgb: string;

	// Modal colors
	modalBg: string;
	modalHeaderBg: string;
	modalText: string;
	modalOverlay: string;
	modalBorder: string;

	// Dark mode variants
	darkBgPrimary: string;
	darkBgSecondary: string;

	// Error state
	error: string;

	// Border color
	border: string;
	borderRgb: string;
}

export interface ThemeGradients {
	primary: string;
	accent: string;
	accentHover: string;
	dialogDark: string;
	fadeBottomDark: string;
	fadeRightTransparent: string;
	lineGlow: string;
	fadeTopDark: string;
	accentSubtle: string;
	accentMedium: string;
	scrollbar: string;
	scrollbarHover: string;
	loadingDark: string;
}

export interface AmbientConfig {
	effect: string;
	color?: string;
	/** Secondary effect color (used by multi-color effects like Joker). */
	color2?: string;
	/** Tertiary effect color (used by multi-color effects like Joker). */
	color3?: string;
	intensity?: number;
	size?: number;
	speed?: number;
	/** Surface translucency so the ambient canvas blends through (0..1). Default 0.85. */
	frostOpacity?: number;
	/** Backdrop blur radius in px applied to surfaces. Default 12. */
	frostBlur?: number;
}

/**
 * A look: a character that also brings its own title face, material and scenery (lib/theme/looks.ts,
 * styles/looks/). The other characters only set corners, edges and shadows.
 */
export type LookCharacter =
	| 'aero' | 'grunge' | 'riso' | 'krathong' | 'khaoma' | 'nganwat'
	| 'light' | 'dark' | 'blue' | 'forest' | 'ember' | 'sakura' | 'space' | 'spire'
	| 'matrix' | 'warp' | 'storm' | 'synapse' | 'longcat' | 'diamonds' | 'pixel';

/** Non-color personality of a theme: radius, border weight, shadow style, grain. */
export type ThemeCharacter = 'soft' | 'ink' | 'pixel' | 'contrast' | LookCharacter;

/** What a look's panels let through. Text contrast is tested against `scene` (looks.test.ts). */
export interface ThemeLook {
	/** How solid the sidebar, companion and rail are over the scenery (0..1). */
	side: number;
	/** How solid the stage is over the scenery (0..1). */
	stage: number;
	/** The darkest, lightest and strongest colors of the scenery, as hex. */
	scene: string[];
	/** Paints for the look's material (its stylesheet reads them as --k-1, --k-2 ...), as hex. */
	paints: string[];
	/** Somebody chose Still or Plain: the picture holds still. */
	still?: boolean;
	/** Somebody chose Plain: one flat color instead of the picture. */
	plain?: boolean;
}

export interface Theme {
	id: string;
	name: string;
	description: string;
	colors: ThemeColors;
	gradients: ThemeGradients;
	ambient?: AmbientConfig;
	/** Defaults to 'soft'. See styles/character.css. */
	character?: ThemeCharacter;
	/** Set together with a LookCharacter. */
	look?: ThemeLook;
}
