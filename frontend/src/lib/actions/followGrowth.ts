import { showNewest } from '$lib/messageViewport';

/**
 * Keeps the newest message in view while a reader is at the end of a conversation: a picture gets its
 * height when it has loaded, and an encrypted one later still, long after the message itself arrived.
 */
export function followGrowth(node: HTMLElement, following: () => boolean) {
	let height = node.scrollHeight;
	const settle = () => {
		const now = node.scrollHeight;
		if (now > height && following()) showNewest(node);
		height = now;
	};
	// In the next frame: moving the list inside the observer's own turn is reported as a loop.
	const sizes = new ResizeObserver(() => requestAnimationFrame(settle));
	const watch = () => { sizes.disconnect(); for (const child of node.children) sizes.observe(child); };
	const children = new MutationObserver(watch);
	children.observe(node, { childList: true });
	watch();
	return {
		update(next: () => boolean) { following = next; },
		destroy() { sizes.disconnect(); children.disconnect(); }
	};
}
