import { pageOf } from '$lib/windowing/panelPages';

export type PortalTarget = HTMLElement | string;

/** Moves an element to the end of its page, or into `target`. */
export function portal(node: HTMLElement, target?: PortalTarget) {
	const page = pageOf(node);
	const into = (next?: PortalTarget): HTMLElement => (typeof next === 'string' ? page.querySelector<HTMLElement>(next) : next) ?? page.body;
	into(target).appendChild(node);

	return {
		update(next?: PortalTarget) {
			const destination = into(next);
			if (destination !== node.parentNode) destination.appendChild(node);
		},
		destroy() {
			node.parentNode?.removeChild(node);
		}
	};
}
