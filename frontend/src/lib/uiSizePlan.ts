/**
 * How far the whole interface can grow on a given screen. Numbers only, no DOM: uiSize.ts applies it.
 *
 * Growing everything by 25% leaves the layout 25% less room, exactly as if the window were smaller.
 * So the size is held back where the layout would no longer fit, and the text alone makes up the
 * rest: the words are always as big as somebody asked for.
 */
export const UI_SIZES = [0.9, 1, 1.12, 1.25, 1.5] as const;
export const MIN_UI_SIZE = 0.85;
export const MAX_UI_SIZE = 1.5;
/** The narrowest phone every page is checked at (scripts/admin-phone-width-browser-smoke.mjs). */
export const NARROWEST_LAYOUT = 320;
/** Under this the app is a phone (`isMobile`, and the `max-width: 768px` rules). */
export const NARROWEST_DESKTOP = 769;
/** Text on its own never grows past what "Text size" always allowed. */
const MAX_TEXT = 1.5;

export interface UiSizeRequest {
	/** Interface size: buttons, icons, spacing and text together. */
	size: number;
	/** The separate "Text size" setting, on top of it. */
	text: number;
	/** Width of the window or phone in ordinary pixels, before any growing. */
	width: number;
	/**
	 * page: the page itself is laid out in a smaller window (phones, the desktop app), so width rules
	 *       see that window and may switch to the phone layout.
	 * css:  a browser tab on a computer. Width rules still see the real window there.
	 */
	way: 'page' | 'css';
}

export interface UiSizePlan {
	/** What everything is multiplied by. */
	zoom: number;
	/** What text is multiplied by on top of that (`--app-font-scale`). */
	text: number;
	/** The screen is too small for the whole of it. */
	heldBack: boolean;
}

export function clampUiSize(value: unknown): number {
	const size = typeof value === 'number' ? value : Number.parseFloat(String(value));
	return Number.isFinite(size) ? Math.min(MAX_UI_SIZE, Math.max(MIN_UI_SIZE, size)) : 1;
}

export function planUiSize({ size, text, width, way }: UiSizeRequest): UiSizePlan {
	const wanted = clampUiSize(size);
	const narrowest = way === 'css' && width >= NARROWEST_DESKTOP ? NARROWEST_DESKTOP : NARROWEST_LAYOUT;
	const room = Math.max(1, Math.floor((width / narrowest) * 1000) / 1000);
	const zoom = wanted <= 1 || !(width > 0) ? wanted : Math.min(wanted, room);
	const heldBack = zoom < wanted - 0.001;
	return {
		zoom,
		text: heldBack ? Math.max(text, Math.min(MAX_TEXT, text * (wanted / zoom))) : text,
		heldBack
	};
}
