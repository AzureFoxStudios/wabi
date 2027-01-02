/**
 * Runs measurements of rows drawn in one go together, before the browser paints. Each row that
 * measures on its own while others are still being put in makes the browser lay out the page again.
 */
let waiting: (() => void)[] = [];

export function measureTogether(measure: () => void): void {
	if (waiting.push(measure) > 1) return;
	queueMicrotask(() => {
		const now = waiting;
		waiting = [];
		for (const each of now) each();
	});
}

const watched = new WeakMap<Element, () => void>();
let observer: ResizeObserver | undefined;

/**
 * Measures again when `element` gets another size. One observer for all rows: with one each, what the first row
 * draws after its measurement makes the browser lay out the page again for the second, and so on down the list.
 */
export function measureOnResize(element: Element, measure: () => void): () => void {
	if (typeof ResizeObserver === 'undefined') return () => {};
	observer ??= new ResizeObserver((entries) => { for (const { target } of entries) watched.get(target)?.(); });
	watched.set(element, measure);
	observer.observe(element);
	return () => { watched.delete(element); observer?.unobserve(element); };
}

let text: { size: number; scale: number } | undefined;

/** How big the page's text is: the same for all rows, so it is read once for everything measured in one go. */
export function textSize(): { size: number; scale: number } {
	if (text) return text;
	const root = getComputedStyle(document.documentElement);
	text = { size: Number.parseFloat(root.fontSize) || 16, scale: Number.parseFloat(root.getPropertyValue('--w-fs')) || 1 };
	queueMicrotask(() => { text = undefined; });
	return text;
}
