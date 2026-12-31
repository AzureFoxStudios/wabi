import { browser } from '$app/environment';
import { writable, type Writable } from 'svelte/store';

/**
 * A list that every window of this browser keeps in the same place. A window that has been open for
 * a while changes what is stored now, not the copy it once read, and hears what the others changed.
 * `onKept` says after each change whether the device took it.
 */
export function listOfAllWindows<T>(key: string, clean: (stored: unknown) => T, empty: T, onKept?: (kept: boolean) => void): Writable<T> {
	/** What the storage held when this window last read or wrote it, so a long list is only read again after somebody else's change. */
	let seen: string | null = null;
	function stored(): T | null {
		if (!browser) return null;
		try {
			const raw = localStorage.getItem(key);
			if (!raw || raw === seen) return null;
			const theirs = clean(JSON.parse(raw));
			seen = raw;
			return theirs;
		} catch {
			return null;
		}
	}
	const list = writable<T>(stored() ?? empty);
	/** False after a full or closed storage: from then on only this window knows its list. */
	let kept = true;
	if (browser) globalThis.window?.addEventListener?.('storage', (event) => {
		if (event.key !== key) return;
		const theirs = stored();
		if (theirs) { kept = true; list.set(theirs); }
	});
	function update(next: (now: T) => T): void {
		list.update((mine) => {
			const now = (kept ? stored() : null) ?? mine;
			const changed = next(now);
			if (browser && changed !== now) {
				const raw = JSON.stringify(changed);
				try { localStorage.setItem(key, raw); seen = raw; kept = true; } catch { kept = false; }
				onKept?.(kept);
			}
			return changed;
		});
	}
	return { subscribe: list.subscribe, update, set: (value) => update(() => value) };
}
