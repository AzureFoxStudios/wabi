// A piece of a page that is not needed for its first look: a tab, a dialog. It comes when somebody opens it, or a
// moment before (`ask`). ui/Later.svelte shows the piece and what there is to say meanwhile. On most devices the
// offline copy (static/sw.js) has the files already.
import { answered } from './flow/load';
import { withLaterWords } from './i18n';
import { addressIn, scriptLater } from './loadLater';
import { withRetries, withStyles } from './withRetries';

export interface LaterPart<C> {
	/** Here already: whoever opens it a second time sees it at once. */
	readonly now: C | undefined;
	ask(): Promise<C>;
}

/** `from` is the import.meta.url of the file that says this line. Keep the line as it is: the build reads it (scripts/first-visit-build.ts). */
export function laterPart<C>(load: () => Promise<{ default: C }>, from: string): LaterPart<C> {
	let now: C | undefined, asking: Promise<C> | null = null;
	const script = scriptLater(load, from, (file) => file.default as C);
	const bring = async () => {
		// Chrome never asks again for a script that an import could not get, nor for one that it needs in turn. So all
		// of them are fetched like any other file first, and a lost one can be asked for again.
		const address = addressIn(String(load), from);
		if (address) await window.__wabiFetchPart?.(new URL(address).pathname);
		return withLaterWords(script());
	};
	return {
		get now() { return now; },
		ask: () => asking ??= withRetries(() => withStyles(bring)).then((part) => (now = part)).catch((error) => {
			asking = null;
			// The server has a newer Wabi than this page: only a reload helps, and the app's own notice offers it.
			if (answered((error as { status?: number })?.status)) window.dispatchEvent(Object.assign(new Event('vite:preloadError'), { payload: error }));
			throw error;
		})
	};
}
