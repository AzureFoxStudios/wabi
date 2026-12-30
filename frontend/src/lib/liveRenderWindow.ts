/**
 * How many messages of a live room this device draws at once: "Messages drawn on this device" in the
 * room's settings. It belongs to the device, not to the room.
 */
const KEY = 'wabi:liveRenderWindow';
const USUAL = 250;

export function liveRenderWindow(): number {
	try {
		const chosen = parseInt(localStorage.getItem(KEY) ?? '', 10);
		return chosen > 0 ? chosen : USUAL;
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
