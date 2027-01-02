import { moved, slotAt, slotBeside, slotNow, type Slot } from './moves';

interface Row { id: number; kind?: string; inside?: boolean }

/**
 * Moving the rows of a list by their handle: with the mouse, with a finger, or with the arrow keys while
 * the handle has the focus. Nothing moves until the row is let go; `over` is where it would land.
 * Each row carries `data-row`, each handle calls `grab` and `key`.
 */
export function dragRows<T extends Row>(the: { rows: () => T[]; list: () => HTMLElement | null | undefined; change: (rows: T[], id: number) => void }) {
	let from = $state(-1);
	let over = $state.raw<Slot | null>(null);

	const put = (at: number, slot: Slot) => {
		const rows = the.rows(), now = slotNow(rows, at);
		if (slot.at !== now.at || slot.inside !== now.inside) the.change(moved(rows, at, slot), rows[at].id);
	};
	function find(y: number): Slot {
		const rows = the.rows(), lines = [...(the.list()?.querySelectorAll<HTMLElement>('[data-row]') ?? [])];
		for (const [at, line] of lines.entries()) {
			const box = line.getBoundingClientRect();
			if (y < box.bottom) return slotAt(rows, from, at, y > box.top + box.height / 2);
		}
		return slotAt(rows, from, rows.length, false);
	}
	const scroller = () => { let node = the.list()?.parentElement; while (node && node.scrollHeight <= node.clientHeight + 1) node = node.parentElement; return node; };

	function grab(event: PointerEvent, at: number): void {
		if (event.button !== 0) return;
		const startY = event.clientY, box = scroller();
		let y = startY, moving = false, frame = 0;
		// A long list goes on under the pointer when it is held near an edge.
		const roll = () => {
			frame = requestAnimationFrame(roll);
			if (!box) return;
			const edge = box.getBoundingClientRect(), by = y < edge.top + 48 ? -8 : y > edge.bottom - 48 ? 8 : 0;
			if (by) { box.scrollTop += by; over = find(y); }
		};
		const move = (next: PointerEvent) => {
			if (next.pointerId !== event.pointerId) return;
			y = next.clientY;
			if (!moving && Math.abs(y - startY) < 4) return;
			if (!moving) { moving = true; from = at; frame = requestAnimationFrame(roll); }
			next.preventDefault();
			over = find(y);
		};
		const end = (last: PointerEvent | KeyboardEvent) => {
			if (last instanceof KeyboardEvent ? last.key !== 'Escape' : last.pointerId !== event.pointerId) return;
			cancelAnimationFrame(frame);
			for (const [name, run] of listeners) window.removeEventListener(name, run as EventListener);
			const slot = over;
			from = -1; over = null;
			if (moving && slot && last.type === 'pointerup') put(at, slot);
		};
		const listeners = [['pointermove', move], ['pointerup', end], ['pointercancel', end], ['keydown', end]] as const;
		for (const [name, run] of listeners) window.addEventListener(name, run as EventListener, { passive: false });
	}
	function key(event: KeyboardEvent, at: number): void {
		if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
		event.preventDefault();
		const slot = slotBeside(the.rows(), at, event.key === 'ArrowDown' ? 1 : -1);
		if (slot) put(at, slot);
	}
	return {
		grab, key,
		get from() { return from; },
		/** The gap to draw the line in, counted in the rows as they stand now, and whether that is in a folder. */
		get line(): Slot | null {
			if (from < 0 || !over) return null;
			const rows = the.rows();
			let block = 1;
			if (rows[from].kind === 'folder') while (rows[from + block]?.inside) block++;
			return { at: over.at > from ? over.at + block : over.at, inside: over.inside };
		}
	};
}
