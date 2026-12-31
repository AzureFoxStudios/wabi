import { writable } from 'svelte/store';

/** Whether project channels show the channel title and view tabs above the project. Off by default for room. */
const KEY = 'wabi:projectChannelBar';
let stored = false;
try { stored = localStorage.getItem(KEY) === '1'; } catch { /* Storage can be disabled. */ }
export const projectChannelBar = writable(stored);
export function toggleProjectChannelBar(): void {
	projectChannelBar.update((shown) => {
		try { localStorage.setItem(KEY, shown ? '0' : '1'); } catch { /* Session choice still works. */ }
		return !shown;
	});
}

/**
 * A project is its own header, so on a computer the bar above it stays away unless the person wants
 * it. While the project's talk is searched it comes back: the search field lives in it, and the way
 * out of the search too.
 */
export function projectHidesBar(at: { phone: boolean; view: string; kind: string | null; barWanted: boolean; searching: boolean }): boolean {
	return !at.phone && at.view === 'messages' && (at.kind === 'lore' || at.kind === 'planning') && !at.barWanted && !at.searching;
}
