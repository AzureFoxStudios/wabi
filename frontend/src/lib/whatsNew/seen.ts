/**
 * Whether this build holds change notes that this person has not looked at: a small dot, nothing else.
 * Kept on the device. The build only carries the names of the notes; their text loads when asked for.
 */
import { writable, type Readable } from 'svelte/store';

const KEY = 'wabi_whats_new_seen';
type Store = Pick<Storage, 'getItem' | 'setItem'>;

const newest = typeof __WABI_NEWEST_CHANGES__ === 'string' ? __WABI_NEWEST_CHANGES__ : '';
function deviceStore(): Store | null {
	try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** On a device that never had Wabi everything is new, so nothing is marked: the next update is. */
export function hasUnseen(now: string, store: Store | null): boolean {
	if (!now || !store) return false;
	try {
		const seen = store.getItem(KEY);
		if (seen === null) store.setItem(KEY, now);
		return seen !== null && seen !== now;
	} catch { return false; }
}

const unseen = writable(hasUnseen(newest, deviceStore()));
export const whatsNewWaits: Readable<boolean> = { subscribe: unseen.subscribe };

export function markWhatsNewSeen(): void {
	try { deviceStore()?.setItem(KEY, newest); } catch { /* A device that keeps nothing shows the dot again. */ }
	unseen.set(false);
}
