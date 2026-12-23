/**
 * Whose Escape is it? A tooltip takes the key only where the person is: inside an open menu or dialog,
 * the tooltip of a control outside it (a tab the pointer happens to rest on) steps aside.
 */
export function escapeIsForAnotherSurface(active: Element | null, control: Element | null): boolean {
	const surface = active?.closest('[role="menu"], [role="dialog"], dialog');
	return !!surface && !(control && surface.contains(control));
}
