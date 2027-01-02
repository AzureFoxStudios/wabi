// A piece of a page that is not needed for its first look: a tab, a dialog. It comes when somebody opens it, or a
// moment before (`ask`). What got lost on the way is asked for again; ui/Later.svelte shows the piece and what there is
// to say meanwhile. On most devices the offline copy (static/sw.js) has the file already.
import { withLaterWords } from './i18n';
import { scriptLater } from './loadLater';
import { withRetries, withStyles } from './withRetries';

export interface LaterPart<C> {
	/** Here already: whoever opens it a second time sees it at once. */
	readonly now: C | undefined;
	ask(): Promise<C>;
}

/** `from` is the import.meta.url of the file that says this line. */
export function laterPart<C>(load: () => Promise<{ default: C }>, from: string): LaterPart<C> {
	let now: C | undefined, asking: Promise<C> | null = null;
	const script = scriptLater(load, from, (file) => file.default as C);
	return {
		get now() { return now; },
		ask: () => asking ??= withRetries(() => withStyles(() => withLaterWords(script())))
			.then((part) => (now = part))
			.catch((error) => { asking = null; throw error; })
	};
}
