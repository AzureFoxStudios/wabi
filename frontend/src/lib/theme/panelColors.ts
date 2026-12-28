/**
 * Per-Panel Color Overrides
 *
 * Lets users give each major panel (server rail, left sidebar, center chat,
 * right panel) its own background — solid color OR gradient — with text that
 * automatically contrasts against the chosen background by default.
 *
 * ── Why this re-tints tokens instead of setting one background var ──────────
 * Every surface in a panel (the shell, plus members list, DMs, notes, message
 * bubbles, cards, headers) paints itself from the shared theme tokens
 * --surface-base / --surface-app / --surface-raised (+ their -rgb variants and
 * the legacy --bg-* aliases). On top of that, when a theme ships an ambient
 * effect, accessibility.css forces panel backgrounds with
 *   background: rgba(var(--surface-base-rgb), var(--surface-frost-opacity)) !important
 * so a single custom background var gets overridden and, worse, child surfaces
 * never follow.
 *
 * The robust fix: scope the ENTIRE surface palette (+ text tokens + opaque
 * frost) to each panel's container. Because CSS custom properties inherit down
 * the DOM, the whole panel — shell and all descendants — recolors together, and
 * the frosted `!important` rules now resolve to the panel's own color instead
 * of fighting it. We additionally paint the shell background explicitly (with
 * `!important` and elevated specificity) so an exact solid/gradient shows even
 * when ambient frosting is active.
 */

import { get } from 'svelte/store';
import type { PanelColorOverride, PanelColors } from '../../types/theme';
import { styleSheet } from '../styleNonce';
import { appliedTheme, deriveRoles, luminance, mixHex, readableOn, toHex } from './roles';
import type { Theme } from './themeTypes';

const STYLE_ELEMENT_ID = 'wabi-panel-overrides';

type Rgb = [number, number, number];

interface PanelSpec {
	key: keyof PanelColors;
	/** Container the scoped variables are attached to. */
	container: string;
	/** Element inside it that paints the panel background; empty when the container paints itself. */
	shell: string;
	/** Center chat is solid-only (a gradient would hide behind opaque content). */
	solidOnly?: boolean;
}

const PANELS: PanelSpec[] = [
	{ key: 'serverRail', container: '.server-rail-container', shell: '.server-rail' },
	{ key: 'leftSidebar', container: '.channel-sidebar-container', shell: '.channel-sidebar' },
	{ key: 'center', container: '.main-content', shell: '.main-content', solidOnly: true },
	{ key: 'rightPanel', container: '.right-panel', shell: '' }
];

/**
 * Parse a representative solid color out of a value that may be a hex color,
 * an rgb()/rgba() string, or a gradient (first color stop is used).
 */
function extractRgb(value: string): Rgb | null {
	if (!value) return null;

	const hexMatch = value.match(/#([0-9a-f]{3}|[0-9a-f]{6})\b/i);
	if (hexMatch) {
		let hex = hexMatch[1];
		if (hex.length === 3) {
			hex = hex
				.split('')
				.map((c) => c + c)
				.join('');
		}
		return [
			parseInt(hex.slice(0, 2), 16),
			parseInt(hex.slice(2, 4), 16),
			parseInt(hex.slice(4, 6), 16)
		];
	}

	const rgbMatch = value.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
	if (rgbMatch) {
		return [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])];
	}

	return null;
}

/** WCAG relative luminance (0 = black, 1 = white). */
function relativeLuminance([r, g, b]: Rgb): number {
	const channel = (c: number) => {
		const s = c / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** Linear mix of a color toward a target by amount (0..1). */
function mix([r, g, b]: Rgb, [tr, tg, tb]: Rgb, amount: number): Rgb {
	const m = (a: number, t: number) => Math.round(a + (t - a) * amount);
	return [m(r, tr), m(g, tg), m(b, tb)];
}

function rgbToHex([r, g, b]: Rgb): string {
	const h = (n: number) => n.toString(16).padStart(2, '0');
	return `#${h(r)}${h(g)}${h(b)}`;
}

function rgbTriple([r, g, b]: Rgb): string {
	return `${r}, ${g}, ${b}`;
}

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];

/**
 * Auto-contrasting text palette for a background.
 * Falls back to light text when the background can't be parsed (e.g. a complex
 * gradient); users can always set an explicit text color instead.
 */
export function contrastText(bg: string): { base: string; secondary: string; muted: string } {
	const rgb = extractRgb(bg);
	const isLightBg = rgb ? relativeLuminance(rgb) > 0.5 : false;

	if (isLightBg) {
		return {
			base: '#141414',
			secondary: 'rgba(20, 20, 20, 0.72)',
			muted: 'rgba(20, 20, 20, 0.5)'
		};
	}
	return {
		base: '#f5f5f7',
		secondary: 'rgba(245, 245, 247, 0.72)',
		muted: 'rgba(245, 245, 247, 0.5)'
	};
}

/** A color or a plain gradient. The value goes into a stylesheet, and themes can come from a file. */
export function safePanelFill(bg: string): boolean {
	return /^(#[0-9a-f]{3,8}|(rgba?|linear-gradient)\([-#%(),.\w\s]+\))$/i.test(bg.trim());
}

export interface PanelGradient {
	angle: number;
	from: string;
	to: string;
}

/** The two ends and the angle of a panel fill; a solid color is a gradient that goes nowhere. */
export function readGradient(bg: string | undefined): PanelGradient {
	const stops = (bg ?? '').match(/#[0-9a-f]{6}\b|#[0-9a-f]{3}\b|rgba?\([^)]*\)/gi)?.map((stop) => toHex(stop)).filter((stop) => stop !== null) ?? [];
	const from = stops[0] ?? '#101417';
	return { angle: Number((bg ?? '').match(/(\d+)deg/)?.[1] ?? 180), from, to: stops[1] ?? from };
}

export const gradientOf = ({ angle, from, to }: PanelGradient): string => `linear-gradient(${angle}deg, ${from} 0%, ${to} 100%)`;

/**
 * The roles of a panel with its own color, derived like a theme's own: quiet text, lines and the
 * accent stay readable on it. Null when the panel has no color of its own.
 */
export function panelRoles(override: PanelColorOverride, theme: Theme): Record<string, string> | null {
	if (!isActive(override)) return null;
	const page = readGradient(override.bg).from;
	const text = (override.autoText === false && override.text && toHex(override.text.trim())) || readableOn(page);
	const [toward, away] = luminance(page) > 0.4 ? ['#000000', '#ffffff'] : ['#ffffff', '#000000'];
	const roles = deriveRoles({
		...theme,
		colors: {
			...theme.colors,
			bgSecondary: page,
			bgTertiary: mixHex(page, toward, 0.08),
			modalBg: mixHex(page, away, 0.2),
			textPrimary: text,
			textSecondary: mixHex(text, page, 0.25),
			textTertiary: mixHex(text, page, 0.42)
		}
	});
	return { ...roles, '--w-bg2': page };
}

const LOOK_ON_OWN_COLOR = [
	'--k-row: var(--w-raise);',
	'--k-row-edge: 0 0 0 0 transparent;',
	'--k-row-text: var(--w-text);',
	'--k-row-mark: var(--w-sig);',
	'--k-key: var(--w-raise);',
	'--k-key-edge: 0 0 0 0 transparent;',
	'--k-chip: var(--w-raise);',
	'--k-chip-edge: 0 0 0 var(--w-bw) var(--w-line);',
	'--k-chip-text: var(--w-text);',
	'--k-chip-quiet: var(--w-mute);',
	'--k-field: var(--w-lift);',
	'--k-title: var(--w-text);',
	'--k-title-shadow: 0 0 0 transparent;',
	// the chosen color itself is solid: scenery shining through would change it
	'--k-side: 100%;',
	'--k-stage: 100%;',
	'--k-stage-sheen: linear-gradient(transparent, transparent);'
];

function isActive(o: PanelColorOverride | undefined): o is PanelColorOverride {
	return !!o && o.enabled === true && !!o.bg && safePanelFill(o.bg);
}

/**
 * Build the scoped CSS rules for a single active panel override.
 */
function buildRules(spec: PanelSpec, override: PanelColorOverride, theme: Theme | null): string {
	const bg = override.bg!.trim();
	const isGradient = override.mode === 'gradient' && !spec.solidOnly;
	const rgb = extractRgb(bg);

	const containerDecls: string[] = [];

	// ── Surface palette (retint so all descendant surfaces follow) ──────────
	if (rgb) {
		const light = relativeLuminance(rgb) > 0.5;
		// "raised" gets a subtle elevation step for depth (buttons, cards, bubbles).
		const raised = mix(rgb, light ? BLACK : WHITE, 0.08);
		// "app" is the deepest layer — nudge slightly away from raised.
		const app = mix(rgb, light ? WHITE : BLACK, 0.05);

		const baseHex = rgbToHex(rgb);
		const raisedHex = rgbToHex(raised);
		const appHex = rgbToHex(app);
		const baseTriple = rgbTriple(rgb);
		const raisedTriple = rgbTriple(raised);
		const appTriple = rgbTriple(app);

		containerDecls.push(
			`--surface-base: ${baseHex};`,
			`--surface-app: ${appHex};`,
			`--surface-raised: ${raisedHex};`,
			`--surface-base-rgb: ${baseTriple};`,
			`--surface-app-rgb: ${appTriple};`,
			`--surface-raised-rgb: ${raisedTriple};`,
			// Legacy aliases still used directly by some components.
			`--bg-secondary: ${baseHex};`,
			`--bg-primary: ${appHex};`,
			`--bg-tertiary: ${raisedHex};`,
			`--bg-secondary-rgb: ${baseTriple};`,
			`--bg-primary-rgb: ${appTriple};`,
			`--bg-tertiary-rgb: ${raisedTriple};`
		);
	}

	// ── Roles: what the app is drawn with. The signature color follows the panel's accent too: the
	// community's own was picked for the page, and can vanish on the color chosen here.
	for (const [name, value] of Object.entries((theme && panelRoles(override, theme)) ?? {})) {
		if (name !== '--w-scrim') containerDecls.push(`${name}: ${value};`);
	}

	// A look's own row, keys, date chip and composer are cut for its own columns. On a color somebody chose
	// they step back to the plain ones, whose text was just derived for it (styles/looks/material.css).
	if (theme?.look) containerDecls.push(...LOOK_ON_OWN_COLOR);

	// Keep the panel opaque so its color isn't washed out by ambient frosting.
	containerDecls.push('--surface-frost-opacity: 1;');

	// ── Text tokens (auto-contrast by default) ──────────────────────────────
	const autoText = override.autoText !== false;
	if (autoText) {
		const { base, secondary, muted } = contrastText(isGradient ? bg : rgbToHex(rgb ?? BLACK));
		containerDecls.push(
			`--text-heading: ${base};`,
			`--text-body: ${base};`,
			`--text-primary: ${base};`,
			`--text-secondary: ${secondary};`,
			`--text-tertiary: ${muted};`,
			`--text-muted: ${muted};`,
			`color: ${base};`
		);
	} else if (override.text && override.text.trim()) {
		const text = override.text.trim();
		containerDecls.push(
			`--text-heading: ${text};`,
			`--text-body: ${text};`,
			`--text-primary: ${text};`,
			`color: ${text};`
		);
	}

	const containerRule = `${spec.container} {\n\t${containerDecls.join('\n\t')}\n}`;

	// ── Shell background (explicit, wins over ambient `!important`) ──────────
	// `.app-container` prefix raises specificity above `[data-ambient] .shell`.
	const shellRule = `.app-container ${`${spec.container} ${spec.shell}`.trim()} {\n\tbackground: ${bg} !important;\n}`;

	return `${containerRule}\n\n${shellRule}`;
}

/** The scoped stylesheet for these panel colors over a theme; empty when no panel has one. */
export function panelColorCss(panelColors: PanelColors | null | undefined, theme: Theme | null): string {
	if (!panelColors || panelColors.enabled === false) return '';
	return PANELS.flatMap((spec) => {
		const override = panelColors[spec.key];
		return typeof override === 'object' && isActive(override) ? [buildRules(spec, override, theme)] : [];
	}).join('\n\n');
}

/**
 * Apply (or clear) per-panel color overrides by writing a scoped stylesheet.
 * Passing an empty/undefined map, or one with `enabled === false`, clears them.
 */
export function applyPanelColors(panelColors?: PanelColors | null): void {
	if (typeof document === 'undefined') return;
	const css = panelColorCss(panelColors, get(appliedTheme));
	if (!css && !document.getElementById(STYLE_ELEMENT_ID)) return;
	styleSheet(STYLE_ELEMENT_ID).textContent = css;
}
