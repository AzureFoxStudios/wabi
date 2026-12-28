import type { Arrivals } from '$lib/arrivals';

/**
 * Slides a new post in the first time it is on screen. One that arrives below the fold waits for
 * the reader to scroll there, so it is noticed then. `is-arriving` holds the animation (forum.css);
 * motion.css ends it at once for people who asked for less motion. The post itself is always
 * readable: without the class, or without an observer, it is simply there.
 */
export function slideInWhenSeen(node: HTMLElement, post: { id: string; arrivals?: Arrivals }) {
	let observer: IntersectionObserver | null = null;
	const play = () => {
		observer?.disconnect();
		observer = null;
		// Once only: not again when a search or a filter brings the row back.
		post.arrivals?.delete(post.id);
		node.classList.add('is-arriving');
	};
	const ended = (event: AnimationEvent) => {
		if (event.target === node) node.classList.remove('is-arriving');
	};
	node.addEventListener('animationend', ended);
	if (post.arrivals?.has(post.id)) {
		const box = node.getBoundingClientRect();
		// On screen already: start before the first frame, or it would flash in place first.
		if (box.top < window.innerHeight && box.bottom > 0 && !coveredByScroller(node, box)) play();
		else if (typeof IntersectionObserver !== 'undefined') {
			observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) play(); }, { threshold: 0.2 });
			observer.observe(node);
		}
	}
	return {
		destroy() {
			observer?.disconnect();
			node.removeEventListener('animationend', ended);
		}
	};
}

/** Scrolled out of the pane it is in, though inside the window. */
function coveredByScroller(node: HTMLElement, box: DOMRect): boolean {
	for (let parent = node.parentElement; parent; parent = parent.parentElement) {
		if (parent.scrollHeight <= parent.clientHeight + 1) continue;
		const pane = parent.getBoundingClientRect();
		if (box.top >= pane.bottom || box.bottom <= pane.top) return true;
	}
	return false;
}
