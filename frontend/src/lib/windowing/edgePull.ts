/**
 * Pulling an edge between two columns. With hundreds of messages in them every step makes the browser wrap all
 * their words again, in the Linux app that takes longer than several pictures. So once a step was too slow, what is in the
 * columns keeps its width while the edge goes on with the mouse, and takes the new one when the mouse rests.
 */
/** Two pictures of a screen at 60 a second. Whoever pulls doesn't see less than that. */
const TOO_SLOW_MS = 33;
const RESTS_AFTER_MS = 120;

export interface EdgePull {
	/** One step: `move` gives the columns their new widths. */
	step: (move: () => void) => void;
	/** The edge is let go. */
	end: () => void;
}

/** `insides`: what fills the columns, one element for each. */
export function createEdgePull(insides: () => (HTMLElement | null | undefined)[]): EdgePull {
	let held: HTMLElement[] = [];
	// Known from the last step, also for the next pull.
	let slow = false;
	let rest: ReturnType<typeof setTimeout> | undefined;

	/** How long until the browser has drawn what was just changed. */
	const measure = (): void => {
		const from = performance.now(), drawn = new MessageChannel();
		drawn.port1.onmessage = () => { slow = performance.now() - from > TOO_SLOW_MS; drawn.port1.close(); };
		requestAnimationFrame(() => drawn.port2.postMessage(0));
	};
	const hold = (): void => {
		if (held.length) return;
		const all = insides().filter((one): one is HTMLElement => Boolean(one?.offsetWidth)), widths = all.map((one) => one.offsetWidth);
		held = all;
		held.forEach((one, index) => {
			one.style.flex = 'none';
			one.style.width = `${widths[index]}px`;
			// Wider than its column for now: it ends at the edge, not on top of the column beside it.
			if (one.parentElement) one.parentElement.style.overflow = 'hidden';
		});
	};
	const letGo = (): void => {
		clearTimeout(rest);
		if (!held.length) return;
		for (const one of held) {
			one.style.flex = '';
			one.style.width = '';
			if (one.parentElement) one.parentElement.style.overflow = '';
		}
		held = [];
		measure();
	};
	return {
		step(move) {
			clearTimeout(rest);
			if (slow) hold();
			move();
			if (held.length) rest = setTimeout(letGo, RESTS_AFTER_MS);
			else measure();
		},
		end: letGo
	};
}
