/**
 * The browser's own question before a reload or a closed tab, for things that exist only in this page.
 * Whatever draftShelf.ts keeps on the device does not ask.
 */
const unsaved = new Set<() => boolean>();
let listening = false;

export function askBeforeLeaving(wouldLose: () => boolean): () => void {
	unsaved.add(wouldLose);
	if (!listening && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
		listening = true;
		window.addEventListener('beforeunload', (event) => {
			if (![...unsaved].some((one) => one())) return;
			event.preventDefault();
			event.returnValue = ''; // Older browsers ask only for this.
		});
	}
	return () => { unsaved.delete(wouldLose); };
}
