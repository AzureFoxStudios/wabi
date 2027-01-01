/**
 * A fold that something may open or close, and that is the person's in between: it acts only when the
 * value itself turns. `<details open={value}>` sets the fold again whenever anything drawn beside it
 * changes, so what somebody has just opened shuts under their eyes.
 */
export function opensWhen(node: HTMLDetailsElement, value: boolean) {
	node.open = value;
	return {
		update(next: boolean) {
			if (next === value) return;
			value = next;
			node.open = next;
		}
	};
}
