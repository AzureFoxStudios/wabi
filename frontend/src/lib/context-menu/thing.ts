/**
 * One line gives a thing its menu:
 *
 *   <li use:thing={{ kind: 'note', title: note.title, actions: () => ({ open: …, pin: …, remove: … }) }}>
 *
 * It opens with the right mouse button, a long press, and the menu key or Shift+F10, always in the one
 * menu (ThingMenuHost). `actions` runs when the menu opens, so a long list costs nothing. For three
 * dots beside it: `<ThingDots thing={…} />` with the same object.
 *
 * The browser's own menu stays in text fields, on marked text, on links inside what somebody wrote,
 * and with Shift and the right button.
 */
import { mount } from 'svelte';
import { longpress } from '$lib/actions/longpress';
import { showThingMenu, type Thing } from './openThing';
import ThingMenuHost from './ThingMenuHost.svelte';

export type { Thing } from './openThing';

let hosted = false;
/** The menu itself, once per window: no page has to remember it, a panel in its own window included. */
function host(): void {
	if (hosted) return;
	hosted = true;
	mount(ThingMenuHost, { target: document.body });
}

const FIELD = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

/** Whether the browser's own menu is the one people want here. */
function browsersOwn(node: HTMLElement, target: Element): boolean {
	if (target.closest(FIELD)) return true;
	const link = target.closest('a[href]');
	return !!link && link !== node && node.contains(link) && !link.hasAttribute('data-thing-link');
}

function onMarkedText(target: Element): boolean {
	const marked = window.getSelection();
	return !!marked && !marked.isCollapsed && marked.toString().trim() !== '' && marked.containsNode(target, true);
}

export function thing(node: HTMLElement, given: Thing | null) {
	host();
	let current = given;
	const name = () => (current ? node.setAttribute('data-thing', current.kind) : node.removeAttribute('data-thing'));
	name();

	/** Things can lie in each other, such as an event in a day: the inner one answers. */
	const mine = (target: EventTarget | null): target is Element => !!current && target instanceof Element && target.closest('[data-thing]') === node;

	function onContextMenu(event: MouseEvent): void {
		if (event.defaultPrevented || !mine(event.target) || browsersOwn(node, event.target)) return;
		// Shift+F10 comes with Shift too, but not from a button of the mouse.
		const touch = (event as PointerEvent).pointerType === 'touch';
		const pointer = touch || event.button === 2 || event.ctrlKey;
		if (pointer && !touch && event.shiftKey) return;
		if (!touch && onMarkedText(event.target)) return;
		const from = document.activeElement instanceof HTMLElement && node.contains(document.activeElement) ? document.activeElement : null;
		if (!showThingMenu(current!, pointer ? { x: event.clientX, y: event.clientY } : { below: from ?? node }, from)) return;
		event.preventDefault();
		event.stopPropagation();
	}

	let held = false;
	const press = longpress(node, {
		onLongPress(event) {
			const touch = event.touches[0] ?? event.changedTouches[0];
			if (!touch || !mine(event.target) || browsersOwn(node, event.target)) return false;
			return (held = showThingMenu(current!, { x: touch.clientX, y: touch.clientY }));
		}
	});
	const onTouchStart = () => { held = false; };
	/** Letting go is not a press: without this the thing opens behind its menu. */
	const onTouchEnd = (event: TouchEvent) => { if (held && event.cancelable) event.preventDefault(); };

	node.addEventListener('contextmenu', onContextMenu);
	node.addEventListener('touchstart', onTouchStart, { passive: true });
	node.addEventListener('touchend', onTouchEnd);

	return {
		update(next: Thing | null) {
			current = next;
			name();
		},
		destroy() {
			press.destroy();
			node.removeEventListener('contextmenu', onContextMenu);
			node.removeEventListener('touchstart', onTouchStart);
			node.removeEventListener('touchend', onTouchEnd);
		}
	};
}
