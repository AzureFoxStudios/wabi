/** Whether the last press was on the board. Where nothing takes the keys, that says who they are for. */
let pressedHere = true;
/** What had the focus when the board was opened. A button in the sidebar keeps it, and the keys are for the board all the same. */
let openedFrom: EventTarget | null = null;
export const boardOpened = (): void => { [pressedHere, openedFrom] = [true, typeof document === 'undefined' ? null : document.activeElement]; };
export const pressedAt = (at: EventTarget | null): void => { pressedHere = onBoard(at); };
const onBoard = (at: EventTarget | null): boolean => at instanceof Element && !!at.closest('.whiteboard-shell');

/** For the keys that do something in every other part of the page as well: scroll, copy, paste. Next to the board there can be a chat. */
export const forThisBoard = (event: Event): boolean => !notForBoard(event) && (event.target === document.body || event.target === openedFrom ? pressedHere : onBoard(event.target));

/** A key or a clipboard event that is not for the board: somebody writes in a field, or a window lies over it. */
export function notForBoard(event: Event): boolean {
	const at = event.target instanceof HTMLElement ? event.target : null;
	return event.defaultPrevented || !!at && (['INPUT', 'TEXTAREA', 'SELECT'].includes(at.tagName) || at.isContentEditable) || !!document.querySelector('[role=dialog]');
}
