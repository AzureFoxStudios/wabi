import { consumeKey, revealOption, suggestionKey } from './navigation';

/**
 * Persistent directories have native action buttons and can outlive a selection.
 * Keep their visible rows and Tab order. Use the same keys and scroll rules as
 * popup suggestions without treating an unchosen row as permission to act.
 */
export function directoryNavigation(single = false) {
	let input: HTMLInputElement | undefined;
	let rows: HTMLElement | undefined;

	function key(event: KeyboardEvent) {
		if (!input || !rows) return;
		const buttons = Array.from(rows.querySelectorAll<HTMLButtonElement>('button:enabled'));
		const current = buttons.indexOf(event.target as HTMLButtonElement);
		const searching = event.target === input;
		if (!searching && current === -1) return;
		const action = suggestionKey(event, buttons.length, searching && single && buttons.length === 1 ? 0 : current, false);
		if (action === 'close' && !searching) {
			consumeKey(event);
			input.focus({ preventScroll: true });
		} else if (action === 'accept' && searching) {
			consumeKey(event);
			buttons[0].click();
		} else if (action && typeof action === 'object') {
			consumeKey(event);
			const button = buttons[action.move];
			button.focus({ preventScroll: true });
			revealOption(rows, button);
		}
	}

	return {
		field(node: HTMLInputElement) {
			input = node;
			node.addEventListener('keydown', key);
			return { destroy() {
				node.removeEventListener('keydown', key);
				if (input === node) input = undefined;
			} };
		},
		list(node: HTMLElement) {
			rows = node;
			node.addEventListener('keydown', key);
			return { destroy() {
				node.removeEventListener('keydown', key);
				if (rows === node) rows = undefined;
			} };
		}
	};
}
