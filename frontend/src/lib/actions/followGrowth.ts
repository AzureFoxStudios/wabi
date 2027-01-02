import { showNewest } from '$lib/messageViewport';

/**
 * Keeps the newest message in view while a reader is at the end of a conversation: a picture gets its
 * height when it has loaded, and an encrypted one later still, long after the message itself arrived.
 * The same when the window or the panel around it gets another width.
 */
export function followGrowth(node: HTMLElement, following: () => boolean) {
	let height = node.scrollHeight, width = node.offsetWidth;
	const settle = () => {
		const now = node.scrollHeight, wide = node.offsetWidth;
		// Pulled narrower, a few messages that had room for all of them may have none now. Only lower is the composer's (`trackStream`).
		if ((now > height || wide !== width) && following()) showNewest(node);
		height = now;
		width = wide;
	};
	// In the next frame: moving the list inside the observer's own turn is reported as a loop.
	const sizes = new ResizeObserver(() => requestAnimationFrame(settle));
	const watch = () => { sizes.disconnect(); sizes.observe(node); for (const child of node.children) sizes.observe(child); };
	const children = new MutationObserver(watch);
	children.observe(node, { childList: true });
	watch();
	return {
		update(next: () => boolean) { following = next; },
		destroy() { sizes.disconnect(); children.disconnect(); }
	};
}
