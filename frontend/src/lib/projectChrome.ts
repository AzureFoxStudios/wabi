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
