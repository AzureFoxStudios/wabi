/**
 * One line gives a thing its menu:
 *
 *   <li use:thing={{ kind: 'note', title: note.title, actions: () => ({ open: …, pin: …, remove: … }) }}>
 *
 * It opens with the right mouse button, a long press, and the menu key or Shift+F10, always in the one
 * menu (ThingMenuHost). `actions` runs when the menu opens, so a long list costs nothing. For three
 * dots beside it: `<ThingDots thing={…} />` with the same object. The wheel button and Ctrl open its
 * address in a new tab, also where the row is no real link.
 *
 * The browser's own menu stays in text fields, on marked text (with a finger on all that is written), on links inside what somebody wrote,
 * and with Shift and the right button. `data-thing-link` marks the link or the button in a row that opens
 * the thing: it belongs to the thing and not to what somebody wrote.
 */
import { mount } from 'svelte';
import { longpress } from '$lib/actions/longpress';
import { closeMenuOf, openInNewTab, showThingMenu, type Thing } from './openThing';
import ThingMenuHost from './ThingMenuHost.svelte';

export type { Thing } from './openThing';

let hosted = false;
/** The menu itself, once per window: no page has to remember it, a panel in its own window included. */
export function host(): void {
	if (hosted || typeof document === 'undefined') return;
	hosted = true;
	// By itself: mounted from within a row, it would go still with that row, and a menu whose entry takes
	// the row away would stay open over the page.
	queueMicrotask(() => mount(ThingMenuHost, { target: document.body }));
}

const FIELD = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

/** Whether the browser's own menu is the one people want here. */
function browsersOwn(node: HTMLElement, target: Element): boolean {
	if (target.closest(FIELD)) return true;
	const link = target.closest('a[href]');
	return !!link && link !== node && node.contains(link) && !link.hasAttribute('data-thing-link');
}

/** A finger marks words with a long press, so what somebody wrote keeps it. */
function inWriting(node: HTMLElement, target: Element): boolean {
	const writing = target.closest('.w-prose');
	return !!writing && node.contains(writing);
}

function onMarkedText(target: Element): boolean {
	const marked = window.getSelection();
	return !!marked && !marked.isCollapsed && marked.toString().trim() !== '' && marked.containsNode(target, true);
}

/** A long press opens a menu: `open` says whether it did. Letting go is not a press then, or the thing opens behind its menu. */
export function held(node: HTMLElement, open: (target: EventTarget | null, at: { x: number; y: number }) => boolean) {
	host();
	let opened = false;
	const press = longpress(node, {
		onLongPress(event) {
			const touch = event.touches[0] ?? event.changedTouches[0];
			return (opened = !!touch && open(event.target, { x: touch.clientX, y: touch.clientY }));
		}
	});
	const onTouchStart = () => { opened = false; };
	const onTouchEnd = (event: TouchEvent) => { if (opened && event.cancelable) event.preventDefault(); };
	node.addEventListener('touchstart', onTouchStart, { passive: true });
	node.addEventListener('touchend', onTouchEnd);
	return {
		destroy() {
			press.destroy();
			node.removeEventListener('touchstart', onTouchStart);
			node.removeEventListener('touchend', onTouchEnd);
		}
	};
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
		if (touch ? inWriting(node, event.target) : onMarkedText(event.target)) return;
		const from = document.activeElement instanceof HTMLElement && node.contains(document.activeElement) ? document.activeElement : null;
		if (!showThingMenu(current!, pointer ? { x: event.clientX, y: event.clientY } : { below: from ?? node }, from, node)) return;
		event.preventDefault();
		event.stopPropagation();
	}

	const press = held(node, (target, at) => mine(target) && !browsersOwn(node, target) && !inWriting(node, target) && showThingMenu(current!, at, null, node));

	const wantsTab = (event: MouseEvent) => event.button === 1 || (event.button === 0 && (event.ctrlKey || event.metaKey));
	/** A real link and a field are the browser's. A button in the row has a meaning of its own, unless it is the one that opens the thing. */
	function byItself(target: Element): boolean {
		const part = target.closest(`a[href], button, ${FIELD}`);
		return !!part && node.contains(part) && !(part.localName === 'button' && (part === node || part.hasAttribute('data-thing-link')));
	}
	function onTabClick(event: MouseEvent): void {
		if (event.defaultPrevented || !wantsTab(event) || !mine(event.target) || byItself(event.target) || !openInNewTab(current!)) return;
		event.preventDefault();
		event.stopPropagation();
	}
	/** Without this the wheel button starts to scroll the page on Windows. */
	function onWheelDown(event: MouseEvent): void {
		if (event.button !== 1 || !mine(event.target) || byItself(event.target)) return;
		const { href, newTab } = current!.actions();
		if (href || newTab) event.preventDefault();
	}

	/** A link that opens the thing is a button to whoever uses the keyboard: Space presses it too. */
	function onKey(event: KeyboardEvent): void {
		if (event.key !== ' ' || event.defaultPrevented || !mine(event.target) || !event.target.matches('a[data-thing-link]')) return;
		event.preventDefault();
		(event.target as HTMLElement).click();
	}

	node.addEventListener('contextmenu', onContextMenu);
	node.addEventListener('keydown', onKey);
	node.addEventListener('click', onTabClick, { capture: true });
	node.addEventListener('auxclick', onTabClick);
	node.addEventListener('mousedown', onWheelDown);

	return {
		update(next: Thing | null) {
			current = next;
			name();
		},
		destroy() {
			closeMenuOf(node);
			press.destroy();
			node.removeEventListener('contextmenu', onContextMenu);
			node.removeEventListener('keydown', onKey);
			node.removeEventListener('click', onTabClick, { capture: true });
			node.removeEventListener('auxclick', onTabClick);
			node.removeEventListener('mousedown', onWheelDown);
		}
	};
}
