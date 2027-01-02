/**
 * How large each panel's own window was last, and where it stood, so that it opens like that again.
 * Kept on this device by "server#account" and panel, as the floating panels are: panel ids can name
 * channels. What no longer fits a screen is put right by the app (src-tauri/src/pop_out.rs) or the browser.
 */
const STORAGE_KEY = 'wabi.panelWindows.v1';
/** The windows opened last. */
const MAX_SAVED = 60;

export interface WindowPlace {
	/** Of the page in it, without the system's frame. */
	width: number;
	height: number;
	/** The window's corner on the screen; missing where nothing tells it (Wayland). */
	x?: number;
	y?: number;
}

const whole = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function readSaved(): Array<[string, Partial<WindowPlace>]> {
	try {
		const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
		return Array.isArray(saved) ? saved.filter((one) => Array.isArray(one) && typeof one[0] === 'string' && one[1] && typeof one[1] === 'object') : [];
	} catch {
		return [];
	}
}

const keyOf = (scope: string, panelId: string): string => `${scope} ${panelId}`;

/** Where this panel's window was last, or null when it had none. */
export function lastPlace(scope: string, panelId: string): WindowPlace | null {
	const place = readSaved().find(([key]) => key === keyOf(scope, panelId))?.[1];
	if (!place) return null;
	const { width, height, x, y } = place;
	if (!whole(width) || !whole(height)) return null;
	return { width, height, ...(whole(x) && whole(y) ? { x, y } : {}) };
}

/** Keep what is known of it now; the rest stays as it was. Where it stands is often told before its size. */
export function keepPlace(scope: string, panelId: string, now: Partial<WindowPlace>): void {
	const key = keyOf(scope, panelId), saved = readSaved();
	const place = { ...saved.find(([known]) => known === key)?.[1], ...now };
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify([...saved.filter(([known]) => known !== key), [key, place]].slice(-MAX_SAVED)));
	} catch { /* it opens in its first size again */ }
}
