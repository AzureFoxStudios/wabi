import { browser } from '$app/environment';
import { writable, type Readable } from 'svelte/store';

/**
 * A list that every window of this browser keeps in the same place. A window that has been open for
 * a while changes what is stored now, not the copy it once read, and hears what the others changed.
 */
export function listOfAllWindows<T>(key: string, clean: (stored: unknown) => T, empty: T): Readable<T> & { change(next: (now: T) => T): void } {
	function stored(): T | null {
		if (!browser) return null;
		try {
			const raw = localStorage.getItem(key);
			return raw ? clean(JSON.parse(raw)) : null;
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
	return {
		subscribe: list.subscribe,
		change(next) {
			list.update((mine) => {
				const now = (kept ? stored() : null) ?? mine;
				const changed = next(now);
				if (browser && changed !== now) {
					try { localStorage.setItem(key, JSON.stringify(changed)); kept = true; } catch { kept = false; }
				}
				return changed;
			});
		}
	};
}
