import { measureOnResize } from '$lib/components/message/measureTogether';

/** A conversation this narrow is drawn as on a phone (styles/stream.css), however wide the window is. */
export const NARROW_STREAM = [560];

const passed = (width: number, steps: readonly number[]): string => steps.filter((step) => width < step).join(' ');

/**
 * Says in `data-below` which of these widths an element is under, for CSS: `[data-below~='560']`. For what has a
 * conversation in it, in place of a size container (`container-type`). With one of those WebKit (the Linux app,
 * Safari) styles every message again at each step of an edge that is pulled; this way only when a step is passed.
 */
export function belowWidth(element: HTMLElement, steps: readonly number[]): { destroy: () => void } {
	const look = (): void => {
		const width = element.offsetWidth, below = passed(width, steps);
		// Put away, it keeps what it had.
		if (width && below !== (element.dataset.below ?? '')) element.dataset.below = below;
	};
	look();
	return { destroy: measureOnResize(element, look) };
}

/**
 * For the markup, before anything can be measured: only the widths the whole window is under, and so everything in it.
 * On a phone the rows are laid out once that way. Beside the page nothing is said until the action has measured,
 * and that is before the first picture.
 */
export const belowAtFirst = (steps: readonly number[]): string => (typeof window === 'undefined' ? '' : passed(window.innerWidth, steps));
