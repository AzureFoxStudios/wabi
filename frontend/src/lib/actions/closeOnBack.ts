/**
 * What covers the page closes with the browser's Back, as on a phone everything does. Opening leaves an
 * entry in the history; Back uses it up and closes, and closing any other way takes it away again.
 */
let layers = 0;

export function closeOnBack(node: HTMLElement, close: () => void) {
	const layer = `${Date.now()}-${++layers}`;
	const onTop = () => (history.state as { wabiLayer?: string } | null)?.wabiLayer === layer;
	const enter = () => history.pushState({ ...(history.state ?? {}), wabiLayer: layer }, '');
	let gone = false;
	enter();
	// First in line: the phone's own Back would close what is underneath as well.
	const back = (event: PopStateEvent) => {
		if (onTop()) return; // something above this one closed
		event.stopImmediatePropagation();
		close();
		// Still here: a question is being asked first ("Discard?"), so the next Back needs its entry.
		setTimeout(() => { if (!gone && node.isConnected) enter(); }, 0);
	};
	window.addEventListener('popstate', back, true);
	return {
		update(next: () => void) { close = next; },
		destroy() {
			gone = true;
			window.removeEventListener('popstate', back, true);
			if (!onTop()) return;
			window.addEventListener('popstate', (event) => event.stopImmediatePropagation(), { capture: true, once: true });
			history.back();
		}
	};
}
