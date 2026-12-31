/**
 * What a hand does to look closely, the same for everything that can be zoomed: the wheel, two fingers,
 * dragging, a double press, and the keys. It holds no view and draws nothing. It says what moved where,
 * and whoever shows the thing does the rest:
 *
 *   <svg use:zoomGestures={{ onstep: (step) => (view = stepped(view, step, limits)) }}>
 *
 * Whatever belongs to two fingers is kept from everybody else in the frame, so a pen or a marker never
 * draws along. A pen that draws is left out with `takes`.
 */
import type { Spot, Step } from './view';

export interface ZoomGestures {
	onstep: (step: Step) => void;
	/**
	 * A press. Buttons in the frame keep theirs. It is called at once, while things stand where they were
	 * pressed. What it answers runs when it is sure: a finger's can still be the first half of a double press.
	 */
	onpress?: (event: MouseEvent) => (() => void) | undefined;
	/** Two quick presses on one spot. With `onpress`, only a finger has it: a mouse has the wheel, and its press counts at once. */
	ondouble?: (at: Spot) => void;
	/** The second finger is down: what the first one had begun does not count. */
	ontwo?: () => void;
	/** Whether this finger, mouse or pen belongs here at all. Without it, every one does. */
	takes?: (event: PointerEvent) => boolean;
	/** Whether this press may move the view. Without it, every one may. */
	drag?: (event: PointerEvent) => boolean;
	/** What the plain wheel does. With 'move', Ctrl and the wheel zoom. */
	wheel?: 'zoom' | 'move';
}

/** One press of + or −. */
export const ZOOM_STEP = 1.5;
/** How long a finger may take for its second press. */
const DOUBLE_MS = 320;
const DOUBLE_APART = 32;
/** How far a press may wander and still be one. */
const WANDER = { mouse: 4, finger: 9 };
const ITS_OWN = 'button, a, input, textarea, select, video, audio, [contenteditable="true"]';

const apart = (a: Spot, b: Spot) => Math.hypot(a.x - b.x, a.y - b.y);

/** How much larger one turn of the wheel makes things. A trackpad sends many small ones, and two fingers on it arrive with Ctrl. */
export function wheelFactor(event: Pick<WheelEvent, 'deltaY' | 'deltaMode' | 'ctrlKey'>): number {
	const pixels = event.deltaY * (event.deltaMode === 0 ? 1 : event.deltaMode === 1 ? 33 : 400);
	return Math.exp(Math.max(-0.25, Math.min(0.25, -pixels * (event.ctrlKey ? 0.01 : 0.0018))));
}

/** What a key means here, or null when it is somebody else's. */
export function zoomKey(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>): 'in' | 'out' | 'whole' | Spot | null {
	if (event.ctrlKey || event.metaKey || event.altKey) return null;
	if (event.key === '+' || event.key === '=') return 'in';
	if (event.key === '-' || event.key === '_') return 'out';
	if (event.key === '0') return 'whole';
	if (!event.shiftKey) return null;
	const way: Record<string, Spot> = { ArrowLeft: { x: 1, y: 0 }, ArrowRight: { x: -1, y: 0 }, ArrowUp: { x: 0, y: 1 }, ArrowDown: { x: 0, y: -1 } };
	return Object.prototype.hasOwnProperty.call(way, event.key) ? way[event.key] : null;
}

export function zoomGestures(frame: HTMLElement | SVGElement, options: ZoomGestures) {
	const fingers = new Map<number, Spot>();
	let drag: { id: number; at: Spot; moving: boolean } | null = null;
	/** Two fingers were down, and not all have left since. The one that stays goes on moving. */
	let two = false;
	/** The click that comes next is the end of a drag or of two fingers. */
	let spent = false;
	let first: { at: Spot; timer: ReturnType<typeof setTimeout> } | null = null;
	let byMouse = true;
	/** The last one that does not belong here. Its click does not either. */
	let refused: number | null = null;

	const spot = (event: MouseEvent): Spot => {
		const box = frame.getBoundingClientRect();
		return { x: event.clientX - box.left, y: event.clientY - box.top };
	};
	/** A button in the frame, a field: what it does with a press is its own. */
	const ownPress = (event: Event): boolean => {
		const own = (event.target as Element).closest?.(ITS_OWN);
		return !!own && own !== frame && frame.contains(own);
	};
	const keep = (event: Event) => { event.stopImmediatePropagation(); event.preventDefault(); };
	const forgetFirst = () => { if (first) clearTimeout(first.timer); first = null; };

	function hand(): { middle: Spot; spread: number } {
		const [a, b = a] = [...fingers.values()];
		return { middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, spread: Math.max(24, apart(a, b)) };
	}

	function down(event: PointerEvent): void {
		if (options.takes?.(event) === false) { refused = event.pointerId; return; }
		if (refused === event.pointerId) refused = null;
		byMouse = event.pointerType === 'mouse';
		if (event.pointerType === 'touch') {
			// The first finger of a new touch: whatever was not seen leaving has left.
			if (event.isPrimary) { fingers.clear(); two = false; }
			fingers.set(event.pointerId, spot(event));
			if (fingers.size > 1) {
				if (!two) { two = spent = true; drag = null; forgetFirst(); options.ontwo?.(); }
				keep(event);
				return;
			}
		}
		spent = false;
		drag = null;
		if (event.button !== 0 || ownPress(event)) return;
		if (options.drag ? options.drag(event) : true) drag = { id: event.pointerId, at: spot(event), moving: false };
	}

	function move(event: PointerEvent): void {
		const to = spot(event);
		if (two) {
			if (!fingers.has(event.pointerId)) return;
			const before = hand();
			fingers.set(event.pointerId, to);
			const after = hand();
			keep(event);
			options.onstep({ factor: after.spread / before.spread, from: before.middle, to: after.middle });
			return;
		}
		if (fingers.has(event.pointerId)) fingers.set(event.pointerId, to);
		if (!drag || drag.id !== event.pointerId) return;
		if (!(event.buttons & 1)) { drag = null; return; }
		if (!drag.moving) {
			if (apart(drag.at, to) < (byMouse ? WANDER.mouse : WANDER.finger)) return;
			drag.moving = spent = true;
			forgetFirst();
			// Goes on outside the frame as well.
			try { frame.setPointerCapture(event.pointerId); } catch { /* it has left already */ }
		}
		options.onstep({ factor: 1, from: drag.at, to });
		drag.at = to;
	}

	function up(event: PointerEvent): void {
		const mine = fingers.delete(event.pointerId);
		if (drag?.id === event.pointerId) drag = null;
		if (!two || !mine) return;
		keep(event);
		if (fingers.size === 0) two = false;
	}

	/** Something else took it over. Catching it here takes it from what was pressed, which says so too. */
	function lost(event: PointerEvent): void {
		if (event.target === frame && drag?.id === event.pointerId) drag = null;
	}

	function click(event: MouseEvent): void {
		// Enter, Space and a screen reader press without a pointer, and have nothing to do with this.
		if (event.detail === 0) return;
		// Older browsers do not say whose click it is: then it is the last one's.
		if (refused !== null && refused === ((event as PointerEvent).pointerId ?? refused)) { refused = null; return; }
		if (spent) { spent = false; keep(event); return; }
		if (ownPress(event)) return;
		if (byMouse || !options.ondouble) {
			if (options.onpress) options.onpress(event)?.();
			else if (event.detail % 2 === 0) options.ondouble?.(spot(event));
			return;
		}
		const at = spot(event);
		// Some browsers count the taps themselves, and hand out only the second of two very quick ones.
		const second = event.detail === 2 || (first !== null && apart(first.at, at) <= DOUBLE_APART);
		forgetFirst();
		if (second) options.ondouble(at);
		else {
			const sure = options.onpress?.(event);
			first = { at, timer: setTimeout(() => { first = null; sure?.(); }, DOUBLE_MS) };
		}
	}

	function wheel(event: WheelEvent): void {
		event.preventDefault();
		const at = spot(event);
		if (options.wheel === 'move' && !event.ctrlKey && !event.metaKey) options.onstep({ factor: 1, from: at, to: { x: at.x - event.deltaX, y: at.y - event.deltaY } });
		else options.onstep({ factor: wheelFactor(event), from: at, to: at });
	}
	// Where a press moves the view, the browser must not carry the picture off as a file. Otherwise it may.
	const noFile = (event: Event) => { if (drag || two) event.preventDefault(); };

	const early = { capture: true };
	const heard: [string, (event: never) => void, AddEventListenerOptions?][] = [
		['pointerdown', down, early], ['pointermove', move, early], ['pointerup', up, early], ['pointercancel', up, early], ['lostpointercapture', lost],
		['click', click, early], ['dragstart', noFile], ['wheel', wheel, { passive: false }]
	];
	for (const [type, hear, how] of heard) frame.addEventListener(type, hear as EventListener, how);
	// Otherwise the browser takes the fingers for itself, to scroll or to zoom the page.
	const touchAction = frame.style.touchAction;
	frame.style.touchAction = 'none';

	return {
		update(next: ZoomGestures) { options = next; },
		destroy() {
			forgetFirst();
			for (const [type, hear, how] of heard) frame.removeEventListener(type, hear as EventListener, how);
			frame.style.touchAction = touchAction;
		}
	};
}
