import { get } from 'svelte/store';
import { callSessions } from './callSessionManager';

/** So long a press still means the call that has just ended. */
const MOMENT_MS = 800;

/**
 * A Leave key (`data-leaves`, the id of its call) makes way as soon as that call is over: for the Leave of the voice room behind it,
 * for the next call of a list, for Send. A press there in that moment was meant for the call. It is the second one of a double click,
 * or both people hung up at once and the other one was first. It reaches nothing.
 */
export function keepLeavePlacesQuiet(): () => void {
	let before = get(callSessions);
	return callSessions.subscribe((calls) => {
		const over = [...before.keys()].filter((id) => !calls.has(id));
		before = calls;
		for (const id of over) for (const key of document.querySelectorAll(`[data-leaves="${CSS.escape(id)}"]`)) {
			const { left, right, top, bottom } = key.getBoundingClientRect(); // the page is not drawn again yet
			if (!key.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))) continue; // in a folded panel, or under something else
			const stop = (event: MouseEvent) => {
				if (get(callSessions).has(id) || event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) return;
				event.preventDefault();
				event.stopPropagation();
			};
			window.addEventListener('click', stop, true);
			setTimeout(() => window.removeEventListener('click', stop, true), MOMENT_MS);
		}
	});
}
