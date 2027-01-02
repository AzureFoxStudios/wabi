import { mobileTabQueue } from '$lib/mobileTabQueue';
import { isDetachedWindow } from '$lib/detachedSession';
import { comeForward } from '$lib/windowing/panelWindows';
import { writable } from 'svelte/store';

export const NOTES_ADDON_ID = 'notes';

export const notesOpenRequest = writable<{ scopeId: string; noteId: string; sequence: number } | null>(null);
let sequence = 0;

function openNotesSurface(target?: { scopeId: string; noteId: string } | Event): void {
	const note = target && 'scopeId' in target && 'noteId' in target ? target : null;
	// A panel in a window of its own has no center stage: the main window opens the note (detachedSession).
	if (isDetachedWindow()) {
		window.dispatchEvent(new CustomEvent('wabi:navigate', { detail: { view: 'notes', ...note } }));
		return;
	}
	if (note) notesOpenRequest.set({ ...note, sequence: ++sequence });
	mobileTabQueue.openAddonTab(NOTES_ADDON_ID);
	comeForward();
}

export { openNotesSurface };
