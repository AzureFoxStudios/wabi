/**
 * Asking before a panel with unsaved words is moved or closed. Moving it puts a fresh copy
 * somewhere else, so what only its own editor knew would be gone without a question.
 */
import { getContext, onDestroy, setContext } from 'svelte';

export interface UnsavedWork {
	dirty: () => boolean;
	/** Ask the person; true lets it go. */
	ask: () => Promise<boolean>;
}

const PANEL = Symbol('panel');
const held = new Map<string, UnsavedWork>();
const asking = new Set<string>();

/** The host tells what it shows which panel it is in. */
export const hostPanel = (id: () => string): void => { setContext(PANEL, id); };

export function holdPanel(id: string, work: UnsavedWork): () => void {
	held.set(id, work);
	// The copy in the new place may have taken over by now.
	return () => { if (held.get(id) === work) held.delete(id); };
}

/** For a component in a panel: `ask` is put to the person before the panel is moved or closed. */
export function askBeforeLeaving(work: UnsavedWork): void {
	const id = getContext<(() => string) | undefined>(PANEL)?.();
	if (id) onDestroy(holdPanel(id, work));
}

/** Do `go` now, or once the person agreed to lose what is unsaved. True when it is done already. */
export function leavePanel(id: string, go: () => void): boolean {
	const work = held.get(id);
	if (!work?.dirty()) {
		go();
		return true;
	}
	if (!asking.has(id)) {
		asking.add(id);
		void work.ask()
			.then((yes) => {
				if (!yes) return;
				held.delete(id);
				go();
			})
			.finally(() => asking.delete(id));
	}
	return false;
}
