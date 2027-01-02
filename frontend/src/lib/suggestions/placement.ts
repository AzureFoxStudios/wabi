import { windowOf } from '$lib/windowing/panelPages';

interface Viewport { left: number; top: number; width: number; height: number }

function screenBounds(node: Node): Viewport {
	const page = windowOf(node), view = page.visualViewport;
	return {
		left: view?.offsetLeft ?? 0, top: view?.offsetTop ?? 0,
		width: view?.width ?? page.innerWidth, height: view?.height ?? page.innerHeight
	};
}

/** A top-layer panel stays clear of clipping parents, the phone keyboard and pinch zoom. */
export function followField(node: HTMLElement, host: HTMLElement, place: (screen: Viewport) => void) {
	const viewport = windowOf(host).visualViewport;
	const update = () => { if (host.isConnected) place(screenBounds(host)); };
	const moved = (event: Event) => {
		if (!(event.target instanceof Node) || !node.contains(event.target)) update();
	};
	node.showPopover?.();
	update();
	const observer = new ResizeObserver(update);
	observer.observe(host);
	window.addEventListener('scroll', moved, true);
	window.addEventListener('resize', update);
	viewport?.addEventListener('resize', update);
	viewport?.addEventListener('scroll', update);
	return { update, destroy() {
		observer.disconnect();
		window.removeEventListener('scroll', moved, true);
		window.removeEventListener('resize', update);
		viewport?.removeEventListener('resize', update);
		viewport?.removeEventListener('scroll', update);
	} };
}

/** Keep the draft visible where possible. An unusually short screen can use
 * the whole available height, with Close still in the first row. */
export function pickerPlacement(anchor: Pick<DOMRect, 'top' | 'right'>, viewport: Viewport) {
	const margin = 8;
	const width = Math.min(480, Math.max(0, viewport.width - 2 * margin));
	const left = Math.max(viewport.left + margin, Math.min(anchor.right - width, viewport.left + viewport.width - width - margin));
	const height = Math.max(0, Math.min(520, viewport.height - 2 * margin,
		Math.max(300, anchor.top - viewport.top - (viewport.width < 600 ? 68 : 112))));
	const bottom = Math.min(viewport.top + viewport.height - margin, Math.max(viewport.top + margin + height, anchor.top - margin));
	return { width, height, top: bottom - height, left };
}

export function placeComposerPicker(node: HTMLElement) {
	const host = node.parentElement;
	if (!host) return;
	return followField(node, host, viewport => {
		const { top, left, width, height } = pickerPlacement(host.getBoundingClientRect(), viewport);
		node.style.width = width + 'px';
		node.style.top = top + 'px';
		node.style.left = left + 'px';
		node.style.setProperty('--picker-height', height + 'px');
	}).destroy;
}
