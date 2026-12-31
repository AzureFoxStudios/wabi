/**
 * Whether somebody can see this part of the page now. A page that Discord covers stays laid out, so that it comes back
 * scrolled where it was; it still hears the window's keys, and it must not take them or count what is in it as read.
 */
export function onScreen(part: Element | null | undefined): boolean {
	return Boolean(part?.getClientRects().length) && getComputedStyle(part!).visibility !== 'hidden';
}
