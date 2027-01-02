/**
 * Windows that show a part of this page. One Wabi runs, in the main window, and a panel in a window of
 * its own is drawn by it: the same memory, the same connection, nothing loads twice. What such a window
 * shows belongs to another document, though, and a page's code asks `window` and `document` for a lot.
 * This file makes up for it in one place, from the first such window on:
 * - listeners on `window` and `document` (a press outside, Escape, a drag) hear those windows too;
 * - size and sight are watched in the window where the element is;
 * - pictures go on while the main window is minimised or covered;
 * - what a press allows (a new tab, the clipboard) is asked of the window that was pressed.
 * Where something opens that belongs to an element, use `pageOf(element)`; for a dialog, `pressedPage()`.
 */

/** Everything a person does, and what the code asks about a window. Not `blur`: leaving the main window for a panel is one already. */
const SHARED: ReadonlySet<string> = new Set([
	'beforeinput', 'input', 'change', 'keydown', 'keyup', 'compositionstart', 'compositionend', 'paste', 'copy', 'cut',
	'click', 'dblclick', 'auxclick', 'contextmenu', 'mousedown', 'mousemove', 'mouseout', 'mouseover', 'mouseup',
	'pointerdown', 'pointermove', 'pointerout', 'pointerover', 'pointerup', 'pointercancel', 'lostpointercapture',
	'touchstart', 'touchmove', 'touchend', 'touchcancel', 'wheel', 'scroll', 'scrollend', 'resize', 'focus', 'focusin', 'focusout',
	'dragenter', 'dragover', 'dragleave', 'dragstart', 'dragend', 'drop', 'selectionchange', 'selectstart', 'fullscreenchange', 'visibilitychange', 'load', 'error'
]);

const open = new Set<Window>();
/** Where the person pressed last. */
let pressed: Window | null = null;

/** The document an element is in. */
export const pageOf = (node: Node | null | undefined): Document => node?.ownerDocument ?? document;
export const windowOf = (node: Node | null | undefined): Window & typeof globalThis => (pageOf(node).defaultView ?? window) as Window & typeof globalThis;
/** The window the person is busy in: where a question or a menu without a place of its own belongs. */
export const pressedWindow = (): Window & typeof globalThis => (pressed && open.has(pressed) && !pressed.closed ? pressed : window) as Window & typeof globalThis;
export const pressedPage = (): Document => pressedWindow().document;
/** What has the focus, in the window of `node`. */
export const focusedBeside = (node: Node | null | undefined): Element | null => pageOf(node).activeElement;

interface Heard { on: 'window' | 'document'; type: string; listener: EventListenerOrEventListenerObject; capture: boolean; run: EventListenerOrEventListenerObject; options: AddEventListenerOptions }
const heard: Heard[] = [];
const sideOf = (page: Window, on: Heard['on']): Window | Document => (on === 'window' ? page : page.document);
const native = { window: [] as unknown[], document: [] as unknown[] } as unknown as Record<Heard['on'], { add: typeof addEventListener; remove: typeof removeEventListener }>;

function forget(entry: Heard): void {
	const at = heard.indexOf(entry);
	if (at >= 0) heard.splice(at, 1);
	native[entry.on].remove.call(sideOf(window, entry.on), entry.type, entry.run, entry.options);
	for (const page of open) sideOf(page, entry.on).removeEventListener(entry.type, entry.run, entry.options);
}

/** Remembers the page's listeners. Runs before anything else of the app does, so that none is missed. */
export function rememberListeners(): void {
	for (const on of ['window', 'document'] as const) {
		const target = sideOf(window, on);
		const { addEventListener: add, removeEventListener: remove } = target;
		native[on] = { add, remove };
		target.addEventListener = function (type: string, listener: EventListenerOrEventListenerObject | null, given?: boolean | AddEventListenerOptions): void {
			if (!listener || !SHARED.has(type)) return add.call(target, type, listener as EventListener, given);
			const options = typeof given === 'object' ? given : { capture: Boolean(given) }, capture = Boolean(options.capture);
			if (options.signal?.aborted || heard.some((one) => one.on === on && one.type === type && one.listener === listener && one.capture === capture)) return;
			const entry: Heard = { on, type, listener, capture, run: listener, options };
			// Once is once, whichever window it was.
			if (options.once) entry.run = function (this: unknown, event: Event) { forget(entry); if (typeof listener === 'function') listener.call(this as Window, event); else listener.handleEvent(event); };
			heard.push(entry);
			options.signal?.addEventListener('abort', () => forget(entry), { once: true });
			add.call(target, type, entry.run as EventListener, options);
			for (const page of open) sideOf(page, on).addEventListener(type, entry.run, options);
		} as typeof target.addEventListener;
		target.removeEventListener = function (type: string, listener: EventListenerOrEventListenerObject | null, given?: boolean | EventListenerOptions): void {
			const capture = Boolean(typeof given === 'object' ? given.capture : given);
			const entry = heard.find((one) => one.on === on && one.type === type && one.listener === listener && one.capture === capture);
			if (entry) forget(entry); else remove.call(target, type, listener as EventListener, given);
		} as typeof target.removeEventListener;
	}
}

type Watcher = ResizeObserver | IntersectionObserver;
/** An observer that watches each element from the window it is in. Made by the main window it would sleep with it. */
function watching(name: 'ResizeObserver' | 'IntersectionObserver'): void {
	const Native = window[name] as unknown as new (callback: (entries: unknown[], observer: unknown) => void, options?: unknown) => Watcher;
	class Shared {
		private own = new Map<Window, Watcher>();
		constructor(private callback: (entries: unknown[], observer: unknown) => void, private options?: unknown) { this.by(window); }
		private by(page: Window): Watcher {
			let one = this.own.get(page);
			if (!one) this.own.set(page, one = new (page === window ? Native : (page as unknown as Record<string, typeof Native>)[name])((entries) => this.callback.call(this, entries, this), this.options));
			return one;
		}
		observe(target: Element, options?: ResizeObserverOptions): void { const page = windowOf(target); (this.by(open.has(page) ? page : window) as ResizeObserver).observe(target, options); }
		unobserve(target: Element): void { for (const one of this.own.values()) one.unobserve(target); }
		disconnect(): void { for (const one of this.own.values()) one.disconnect(); }
		takeRecords(): unknown[] { return [...this.own.values()].flatMap((one) => ('takeRecords' in one ? one.takeRecords() : [])); }
		get root(): unknown { return (this.by(window) as IntersectionObserver).root; }
		get rootMargin(): string { return (this.by(window) as IntersectionObserver).rootMargin; }
		get thresholds(): readonly number[] { return (this.by(window) as IntersectionObserver).thresholds; }
	}
	(window as unknown as Record<string, unknown>)[name] = Shared;
}

/** A window that is minimised or covered gets no pictures, and the code that waits for the next one would stop in every window. */
function framing(): void {
	const ask = window.requestAnimationFrame.bind(window), drop = window.cancelAnimationFrame.bind(window);
	let last = 0;
	const waiting = new Map<number, () => void>();
	window.requestAnimationFrame = (callback) => {
		if (!open.size) return ask(callback);
		const id = -++last, asked: Array<[Window, number]> = [];
		const end = (): void => { waiting.delete(id); clearTimeout(late); for (const [page, one] of asked) if (page === window) drop(one); else if (!page.closed) page.cancelAnimationFrame(one); };
		const from = (page: Window): void => { asked.push([page, (page === window ? ask : page.requestAnimationFrame.bind(page))((at) => { end(); callback(page === window ? at : performance.now()); })]); };
		const first = pressedWindow();
		const late = setTimeout(() => { for (const page of [window, ...open]) if (page !== first && !page.closed) from(page); }, 120);
		from(first);
		waiting.set(id, end);
		return id;
	};
	window.cancelAnimationFrame = (id) => { const end = waiting.get(id); if (end) end(); else drop(id); };
}

/** What a browser only does for a window that was pressed. */
function pressing(): void {
	const open = window.open.bind(window);
	window.open = (...words) => { const page = pressedWindow(); return page === window ? open(...words) : page.open(...words); };
	const board = navigator.clipboard as unknown as Record<string, (...words: unknown[]) => unknown> | undefined;
	if (board) for (const name of ['writeText', 'write', 'readText', 'read']) {
		const own = board[name]?.bind(board);
		if (own) Object.defineProperty(board, name, { configurable: true, writable: true, value: (...words: unknown[]) => { const page = pressedWindow(); return page === window ? own(...words) : (page.navigator.clipboard as unknown as typeof board)[name](...words); } });
	}
}

/** The look of this page in the other one: attributes of `<html>` and `<body>`, and every style sheet, now and later. */
function dress(page: Document): { ready: Promise<unknown>; stop: () => void } {
	const attributes = (from: Element, to: Element): void => {
		for (const { name } of [...to.attributes]) if (!from.hasAttribute(name) && name !== 'data-panel-window') to.removeAttribute(name);
		for (const { name, value } of from.attributes) if (to.getAttribute(name) !== value) to.setAttribute(name, value);
	};
	const pairs = [[document.documentElement, page.documentElement], [document.body, page.body]] as const;
	const copies = new Map<Node, HTMLElement>();
	const isLook = (node: Node): node is HTMLElement => node.nodeName === 'STYLE' || (node.nodeName === 'LINK' && /\b(stylesheet|icon)\b/.test((node as HTMLLinkElement).rel));
	const loads: Promise<unknown>[] = [];
	const copy = (node: HTMLElement): void => {
		const twin = page.importNode(node, true);
		copies.set(node, twin);
		// In the order of the page: a later rule wins.
		let after: Node | null = node.nextSibling;
		while (after && !copies.has(after)) after = after.nextSibling;
		if ((twin as HTMLLinkElement).rel === 'stylesheet') loads.push(new Promise((done) => { twin.addEventListener('load', done); twin.addEventListener('error', done); }));
		page.head.insertBefore(twin, after ? copies.get(after)! : null);
	};
	for (const [from, to] of pairs) attributes(from, to);
	for (const node of document.querySelectorAll('head > *, body > style, body > link')) if (isLook(node)) copy(node as HTMLElement);
	const look = new MutationObserver(() => { for (const [from, to] of pairs) attributes(from, to); });
	for (const [from] of pairs) look.observe(from, { attributes: true });
	const sheets = new MutationObserver((changes) => {
		for (const { target, removedNodes, addedNodes, type } of changes) {
			for (const node of removedNodes) { copies.get(node)?.remove(); copies.delete(node); }
			for (const node of addedNodes) if (node.parentNode === document.head && isLook(node) && !copies.has(node)) copy(node);
			const style = type === 'characterData' ? target.parentNode : target;
			const twin = style && copies.get(style);
			if (twin && style) { attributes(style as Element, twin); if (twin.nodeName === 'STYLE' && twin.textContent !== style.textContent) twin.textContent = style.textContent; }
		}
	});
	sheets.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true });
	return { ready: Promise.all(loads), stop: () => { look.disconnect(); sheets.disconnect(); } };
}

let set = false;
/** Makes a blank window one of this page's. `ready`: everything has its look. Call `stop` when it goes. */
export function joinPage(page: Window): { ready: Promise<unknown>; stop: () => void } {
	if (!set) {
		set = true;
		watching('ResizeObserver');
		watching('IntersectionObserver');
		framing();
		pressing();
		for (const type of ['pointerdown', 'keydown', 'focus']) native.window.add.call(window, type, () => { pressed = window; }, true);
	}
	open.add(page);
	for (const type of ['pointerdown', 'keydown', 'focus']) page.addEventListener(type, () => { pressed = page; }, true);
	for (const { on, type, run, options } of heard) sideOf(page, on).addEventListener(type, run, options);
	const { ready, stop } = dress(page.document);
	return { ready, stop: () => { stop(); open.delete(page); if (pressed === page) pressed = null; } };
}
