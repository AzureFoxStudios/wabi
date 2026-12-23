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
