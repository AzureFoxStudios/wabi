export interface LongPressOptions {
	duration?: number;
	cancelOnMove?: number;
	/** Give back `false` when this press was not meant for the node: then whatever is around it gets it. */
	onLongPress: (event: TouchEvent) => unknown;
}

/** One press, one answer: a link card in a message opens its own menu and not the message's behind it. */
const taken = new WeakSet<TouchEvent>();

export function longpress(node: HTMLElement, options: LongPressOptions) {
	let timer: ReturnType<typeof setTimeout> | null = null;
	let startX = 0;
	let startY = 0;
	let fired = false;

	const duration = options.duration ?? 500;
	const cancelOnMove = options.cancelOnMove ?? 10;
	let onLongPress = options.onLongPress;

	function handleTouchStart(event: TouchEvent) {
		// A second finger zooms: that is no press, and the first one was none either.
		cancel();
		if (event.touches.length > 1) return;
		const touch = event.touches[0];
		startX = touch.clientX;
		startY = touch.clientY;
		fired = false;

		timer = setTimeout(() => {
			if (taken.has(event)) return;
			fired = onLongPress(event) !== false;
			if (fired) taken.add(event);
		}, duration);
	}

	function handleTouchMove(event: TouchEvent) {
		if (!timer) return;
		const touch = event.touches[0];
		const dx = touch.clientX - startX;
		const dy = touch.clientY - startY;
		if (Math.sqrt(dx * dx + dy * dy) > cancelOnMove) {
			cancel();
		}
	}

	function handleTouchEnd() {
		cancel();
	}

	function handleContextMenu(event: Event) {
		if (fired) {
			event.preventDefault();
			event.stopPropagation();
		}
	}

	function cancel() {
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
	}

	node.addEventListener('touchstart', handleTouchStart, { passive: true });
	node.addEventListener('touchmove', handleTouchMove, { passive: true });
	node.addEventListener('touchend', handleTouchEnd, { passive: true });
	node.addEventListener('touchcancel', handleTouchEnd, { passive: true });
	node.addEventListener('contextmenu', handleContextMenu);

	return {
		update(newOptions: LongPressOptions) {
			onLongPress = newOptions.onLongPress;
		},
		destroy() {
			cancel();
			node.removeEventListener('touchstart', handleTouchStart);
			node.removeEventListener('touchmove', handleTouchMove);
			node.removeEventListener('touchend', handleTouchEnd);
			node.removeEventListener('touchcancel', handleTouchEnd);
			node.removeEventListener('contextmenu', handleContextMenu);
		}
	};
}
