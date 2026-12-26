/**
 * Keeps pointer positions and measured boxes in the page's own pixels while a browser tab is grown
 * with CSS `zoom`.
 *
 * With `zoom: 1.25` on the page, `left: 100px` is drawn at 125, but the pointer and
 * getBoundingClientRect() still answer 125. Menus, drags and resize handles copy the one into the
 * other, so each would land a quarter too far. About 80 files do that, and so do libraries. Here
 * the answers are divided once, where they come from, so none of them has to know.
 *
 * Phones and the desktop app do not need it: there the page itself is laid out smaller.
 */
type Win = Window & typeof globalThis;

export interface ZoomCoordinates { remove(): void }

export function installZoomCoordinates(zoom: () => number, win: Win = window, rectsAreScaled = true): ZoomCoordinates {
	const undo: Array<() => void> = [];

	function redefine(target: object, name: string, change: (old: PropertyDescriptor) => PropertyDescriptor): void {
		const old = Object.getOwnPropertyDescriptor(target, name);
		if (!old || old.configurable === false) return;
		Object.defineProperty(target, name, { ...change(old), configurable: true });
		undo.push(() => Object.defineProperty(target, name, old));
	}
	const divided = (target: object | undefined, names: string[], when: (self: any) => boolean = () => true) => {
		if (!target) return;
		for (const name of names) redefine(target, name, (old) => ({
			enumerable: old.enumerable,
			set: old.set,
			get(this: unknown) {
				const value = old.get ? old.get.call(this) : old.value;
				return typeof value === 'number' && when(this) ? value / zoom() : value;
			}
		}));
	};
	const method = (target: object | undefined, name: string, wrap: (call: (...args: any[]) => any) => (...args: any[]) => any) => {
		if (!target) return;
		redefine(target, name, (old) => ({
			enumerable: old.enumerable,
			writable: true,
			value(this: unknown, ...args: any[]) { return wrap((...inner) => old.value.apply(this, inner))(...args); }
		}));
	};

	// An event the app makes itself (a long press turned into a right click) already carries divided numbers.
	const real = (event: Event) => event.isTrusted;
	divided(win.MouseEvent?.prototype, ['clientX', 'clientY', 'x', 'y', 'pageX', 'pageY'], real);
	divided(win.Touch?.prototype, ['clientX', 'clientY', 'pageX', 'pageY']);
	divided(win, ['innerWidth', 'innerHeight']);
	divided(win.VisualViewport?.prototype, ['width', 'height', 'offsetLeft', 'offsetTop']);

	if (rectsAreScaled) {
		const smaller = (box: DOMRect) => new win.DOMRect(box.x / zoom(), box.y / zoom(), box.width / zoom(), box.height / zoom());
		for (const proto of [win.Element?.prototype, win.Range?.prototype]) {
			method(proto, 'getBoundingClientRect', (call) => () => smaller(call()));
			method(proto, 'getClientRects', (call) => () => Array.from(call() as DOMRectList, smaller));
		}
	}
	// These take a position, so it goes back to what the browser expects.
	for (const name of ['elementFromPoint', 'elementsFromPoint', 'caretRangeFromPoint', 'caretPositionFromPoint']) {
		const owner = [win.Document?.prototype, (win as any).DocumentOrShadowRoot?.prototype].find((proto) => proto && Object.hasOwn(proto, name));
		method(owner, name, (call) => (x: number, y: number, ...rest) => call(x * zoom(), y * zoom(), ...rest));
	}
	return { remove() { for (const put of undo.splice(0).reverse()) put(); } };
}
