/**
 * Where the page starts: 0 in a browser, below the title bar Wabi draws itself on the desktop.
 * Anything placed against the window (menus, popovers, floating panels) counts from here, or its
 * first rows end up under the title bar.
 */
export function pageTop(): number {
	if (typeof document === 'undefined') return 0;
	const root = document.documentElement;
	if (root?.dataset?.desktopShell !== 'true') return 0;
	return parseFloat(getComputedStyle(root).getPropertyValue('--desktop-titlebar-height')) || 0;
}
