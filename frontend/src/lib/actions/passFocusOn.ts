/**
 * For buttons that go away with what they are about, such as "Remove" under a message. Whoever pressed one with
 * the keyboard or through a screen reader goes on at its row, or at the one that stood next to it. The row takes
 * the focus and not one of its buttons, so that a second Enter does nothing.
 */
const ROWS = '[data-message-id], .micro-dm-row, .w-srow';

export function passFocusOn(node: HTMLElement): { destroy(): void } {
	let row: HTMLElement | null = null;
	let next: HTMLElement | undefined;
	const pressed = (event: MouseEvent) => {
		// A pointer has no place to lose.
		row = event.detail === 0 ? node.closest<HTMLElement>(ROWS) : null;
		let list = row?.parentElement;
		while (list && list.querySelectorAll(ROWS).length < 2) list = list.parentElement;
		const rows = list ? [...list.querySelectorAll<HTMLElement>(ROWS)] : [];
		const at = rows.indexOf(row!);
		next = rows[at + 1] ?? rows[at - 1];
	};
	node.addEventListener('click', pressed);
	return {
		destroy() {
			node.removeEventListener('click', pressed);
			if (row) queueMicrotask(() => {
				const to = row!.isConnected ? row! : next;
				if (!to?.isConnected || document.activeElement !== document.body) return;
				to.tabIndex = -1;
				to.focus({ preventScroll: true });
			});
		}
	};
}
