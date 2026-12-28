import { readable } from 'svelte/store';

export const pageVisible = readable(false, set => {
	if (typeof document === 'undefined') return;
	const update = () => set(!document.hidden);
	document.addEventListener('visibilitychange', update);
	update();
	return () => document.removeEventListener('visibilitychange', update);
});

const watchers = new Map<Element, (value: boolean) => void>();
let observer: IntersectionObserver | undefined;

export function watchVisibility(node: HTMLElement, set: (value: boolean) => void) {
	if (typeof IntersectionObserver === 'undefined') { set(true); return; }
	observer ??= new IntersectionObserver(entries => {
		for (const entry of entries) watchers.get(entry.target)?.(entry.isIntersecting);
	});
	watchers.set(node, set);
	observer.observe(node);
	return () => {
		observer?.unobserve(node);
		watchers.delete(node);
		if (!watchers.size) { observer?.disconnect(); observer = undefined; }
	};
}
