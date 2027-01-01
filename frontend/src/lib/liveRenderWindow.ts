import { WINDOW_ROWS } from './historyWindow';

/**
 * How many messages of a live room this device draws at once: "Messages drawn on this device" in the
 * room's settings. It belongs to the device, not to the room.
 */
const KEY = 'wabi:liveRenderWindow';
const USUAL = 250;
export const FEWEST_DRAWN = 50;
/** No room holds more of its latest messages on a device than this (historyWindow.ts). */
export const MOST_DRAWN = WINDOW_ROWS;

export function liveRenderWindow(): number {
	try {
		const chosen = parseInt(localStorage.getItem(KEY) ?? '', 10);
		return chosen > 0 ? Math.min(MOST_DRAWN, Math.max(FEWEST_DRAWN, chosen)) : USUAL;
	} catch {
		return USUAL;
	}
}

export function setLiveRenderWindow(count: number): void {
	try {
		localStorage.setItem(KEY, String(count));
	} catch {
		// A device that keeps nothing draws the usual number.
	}
}
