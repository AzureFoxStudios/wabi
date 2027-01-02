/**
 * The key to the private tunnel, added where requests leave the page.
 *
 * Over private access the desktop app talks to `http://127.0.0.1:<port>`, a door
 * on this computer that opens only with a key made anew for every connection.
 * The key stands in front of the path: `/_wabi-tunnel/<key>/api/…`.
 *
 * The rest of the app does not know that. It works with the plain address: it
 * stores it, compares it, shows it and copies it. This module writes the key into
 * a request at the last moment and takes it off whatever the page reads back. So
 * a new feature cannot forget the key, and has none to leak.
 *
 * What it covers is `COVERED` in `tunnelDoor.guard.test.ts`, which fails when the
 * app starts to load something in a way this module does not see.
 * Design: docs/plans/2026-12-23-desktop-tunnel-gate.md
 */

import { CLOSED, copiedText, UNSAID } from './copiedText';

export type TunnelDoor = {
	/** `http://127.0.0.1:<port>`, as the rest of the app knows it. */
	origin: string;
	key: string;
	/** Whether other programs on this computer get through without the key. */
	open: boolean;
	/** Only for joining, with an invitation's key. Nobody comes back to this address. */
	visiting?: boolean;
};
export type TunnelStatus = { connected: boolean; proxyPort: number | null; tunnelKey?: string | null; openToLocalPrograms?: boolean; visiting?: boolean };

const PREFIX = '/_wabi-tunnel/';
const ADDRESSES_KEY = 'wabi.tailcat.addresses';
const CHANNEL = 'wabi-tunnel-door';
const DOOR_ADDRESS = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;
/** An app that waits for its own native part for ever would never open. */
const PATIENCE_MS = 3000;
/** A place that is reached this way only is connected to before the page asks for anything. */
const OPENING_MS = 12_000;

let door: TunnelDoor | null = null;
let addresses = new Set<string>();
/** The ones somebody only came in by. This window sends nothing there either once they are shut, but they take no room from places that are saved. */
const visits = new Set<string>();

/** Whether `rest` is where an address goes on after its host and port. */
const ends = (rest: string): boolean => rest === '' || /^[/?#]/.test(rest);

/** The same address with the key, if it is at the door. Every other address as it is. */
export function keyedUrl(url: string): string {
	if (abandoned(url)) return NOTHING;
	if (!door) return url;
	const start = url.length - url.trimStart().length;
	for (const origin of [door.origin, door.origin.replace('http:', 'ws:')]) {
		if (!url.startsWith(origin, start)) continue;
		const rest = url.slice(start + origin.length);
		if (!ends(rest) || rest.startsWith(PREFIX)) return url;
		return `${origin}${PREFIX}${door.key}${rest.startsWith('/') ? '' : '/'}${rest}`;
	}
	return url;
}

/** Any text without the key. */
export function withoutKey(text: string): string {
	if (!door || !text.includes(door.key)) return text;
	return text.replaceAll(`${PREFIX}${door.key}`, '').replaceAll(door.key, '');
}

/** `url(…)` in a style. */
const keyedStyle = (style: string): string =>
	style.replace(/(url\(\s*(?:"|'|&quot;)?)([^"')\s]+)/gi, (_all, before: string, url: string) => before + keyedUrl(url));
/** The addresses of a `srcset`, not what stands inside one of them. */
const keyedSrcset = (set: string): string => set.replace(/(^|\s)(\S+)/g, (_all, before: string, url: string) => before + keyedUrl(url));

/**
 * What loads a file by itself. A link (`a`) loads nothing until it is clicked and
 * then goes through `outsideLinks.ts`, so it keeps the plain address and can be
 * copied. A frame would show its own address, key and all, to the page inside it;
 * the desktop app allows no frame of a server.
 */
const LOADING: Record<string, RegExp> = {
	src: /^(img|source|video|audio|track|input)$/i,
	srcset: /^(img|source)$/i,
	poster: /^video$/i,
	href: /^(image|use|feimage|link)$/i,
	'xlink:href': /^(image|use|feimage)$/i
};
const LOADS_BY_ITSELF = ['[src]', '[srcset]', '[poster]', '[style]', 'link[href]', 'image', 'use', 'feImage'].join(',');

/** What an element's attribute is set to. */
export function keyedAttribute(element: { localName: string }, name: string, value: string): string {
	const attribute = name.toLowerCase();
	if (attribute === 'style') return keyedStyle(value);
	if (!LOADING[attribute]?.test(element.localName)) return value;
	return attribute === 'srcset' ? keyedSrcset(value) : keyedUrl(value);
}

/** The door this window uses now, without its key. */
export const tunnelDoor = (): { origin: string; open: boolean } | null => door && { origin: door.origin, open: door.open };

/** Whether another program (the browser) would be turned away at this address. */
export function closedToOthers(url: string): boolean {
	return door !== null && !door.open && url.startsWith(door.origin) && ends(url.slice(door.origin.length));
}

/**
 * A sign-in belongs to an address, and once the tunnel is gone any program can
 * take that port. So the app sends nothing to an address of its tunnels while the
 * tunnel is not there.
 */
function abandoned(url: string): boolean {
	const origin = /^\s*(?:http|ws)(:\/\/127\.0\.0\.1:\d+)(?=[/?#]|$)/i.exec(url);
	return origin !== null && `http${origin[1]}` !== door?.origin && addresses.has(`http${origin[1]}`);
}
/** What a picture gets in place of an address nothing may be sent to. */
const NOTHING = 'data:,';
const NOT_CONNECTED = 'Private access is not connected';

function readAddresses(): Set<string> {
	try {
		const kept: unknown = JSON.parse(localStorage.getItem(ADDRESSES_KEY) ?? '[]');
		return new Set(Array.isArray(kept) ? kept.filter((origin) => typeof origin === 'string' && DOOR_ADDRESS.test(origin)) : []);
	} catch {
		return new Set();
	}
}

function keepAddress({ origin, visiting }: TunnelDoor): void {
	const kept = readAddresses();
	if (visiting && !kept.has(origin)) {
		visits.add(origin);
		addresses = new Set([...kept, ...visits]);
		return;
	}
	visits.delete(origin);
	kept.delete(origin);
	kept.add(origin);
	const last = [...kept].slice(-64);
	addresses = new Set([...last, ...visits]);
	try { localStorage.setItem(ADDRESSES_KEY, JSON.stringify(last)); } catch { /* This window still knows it. */ }
}

/**
 * A place in another house that this app knows, but is not connected to: it holds one such line at a
 * time. Nothing comes from there until somebody opens it, and the list of servers says so.
 */
export function waitsToBeOpened(url: string): boolean {
	return addresses.has(url.replace(/\/+$/, '')) && door?.origin !== url.replace(/\/+$/, '');
}

/** An address on this computer that stands for a place somewhere else: nothing to show anybody. Another window may have added it. */
export const isTunnelAddress = (url: string): boolean => readAddresses().has(url.replace(/\/+$/, ''));

/** Somebody chose this address for a server of its own, so it is no longer one of ours. */
export function forgetTunnelAddress(url: string): boolean {
	const origin = /^http:\/\/127\.0\.0\.1:\d+/.exec(url)?.[0];
	if (!origin || origin === door?.origin) return false;
	const kept = readAddresses();
	const was = kept.delete(origin);
	visits.delete(origin);
	addresses = new Set([...kept, ...visits]);
	if (!was) return false;
	try { localStorage.setItem(ADDRESSES_KEY, JSON.stringify([...kept])); } catch { /* This window still knows it. */ }
	return true;
}

let hooked = false;

/** From here on every request of this window goes through this module. */
export function hookRequests(view: Window & typeof globalThis = window): void {
	if (hooked) return;
	hooked = true;

	const nativeFetch = view.fetch;
	view.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
		const request = typeof input === 'object' && 'url' in input ? input : null;
		const url = request ? request.url : String(input);
		if (abandoned(url)) return Promise.reject(new TypeError(NOT_CONNECTED));
		const address = keyedUrl(url);
		const options = typeof init?.body === 'string' ? { ...init, body: withoutKey(init.body) } : init;
		if (address === url) return nativeFetch.call(view, request ?? withoutUnlessDoor(url), options);
		if (!request?.body) return nativeFetch.call(view, request ? new view.Request(address, request) : address, options);
		// Copied with its body, a request would send it as a stream, which Chromium refuses here.
		return request.arrayBuffer().then((body) => nativeFetch.call(view, address, {
			method: request.method, headers: request.headers, signal: request.signal, credentials: request.credentials, mode: request.mode, cache: request.cache, redirect: request.redirect, body, ...options
		}));
	} as typeof fetch;

	const xhr = view.XMLHttpRequest.prototype;
	const nativeOpen = xhr.open as (this: XMLHttpRequest, ...given: unknown[]) => void;
	xhr.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
		if (abandoned(String(url))) throw new TypeError(NOT_CONNECTED);
		nativeOpen.call(this, method, withoutUnlessDoor(keyedUrl(String(url))), ...(rest.length ? rest : [true]));
	} as typeof xhr.open;
	const nativeSend = xhr.send;
	xhr.send = function (body) { nativeSend.call(this, typeof body === 'string' ? withoutKey(body) : body); };

	view.WebSocket = new Proxy(view.WebSocket, {
		construct(Native, [url, ...rest], target) {
			if (abandoned(String(url))) throw new TypeError(NOT_CONNECTED);
			return Reflect.construct(Native, [withoutUnlessDoor(keyedUrl(String(url))), ...rest], target);
		}
	});
	const socket = view.WebSocket.prototype;
	const nativeSocketSend = socket.send;
	socket.send = function (data) { nativeSocketSend.call(this, typeof data === 'string' ? withoutKey(data) : data); };

	hookElements(view);
	hookReads(view);
	hookCopies(view);
}

/** The key goes to the door and nowhere else, however it got into an address. */
function withoutUnlessDoor(url: string): string {
	return door && (url.startsWith(`${door.origin}/`) || url.startsWith(`${door.origin.replace('http:', 'ws:')}/`)) ? url : withoutKey(url);
}

type Change = (this: any, value: string) => string;

/** Wrap one property: `write` changes what is set, and what is read has no key. */
function wrap(owner: object, name: string, write?: Change): void {
	const native = Object.getOwnPropertyDescriptor(owner, name);
	if (!native?.get || !native.configurable) return;
	Object.defineProperty(owner, name, {
		...native,
		get() {
			const value = native.get!.call(this);
			return typeof value === 'string' ? withoutKey(value) : value;
		},
		...(native.set && write ? { set(value: unknown) { native.set!.call(this, value == null ? value : write.call(this, String(value))); } } : {})
	});
}

function hookElements(view: Window & typeof globalThis): void {
	const element = view.Element.prototype;
	const nativeGet = element.getAttribute, nativeSet = element.setAttribute, nativeSetNS = element.setAttributeNS;
	element.setAttribute = function (name, value) { nativeSet.call(this, name, keyedAttribute(this, String(name), String(value))); };
	element.setAttributeNS = function (space, name, value) { nativeSetNS.call(this, space, name, keyedAttribute(this, String(name), String(value))); };
	const nativeGetNS = element.getAttributeNS;
	const clean = (value: string | null) => (value === null ? null : withoutKey(value));
	element.getAttribute = function (name) { return clean(nativeGet.call(this, name)); };
	element.getAttributeNS = function (space, name) { return clean(nativeGetNS.call(this, space, name)); };

	const address = (attribute: string): Change => function (this: Element, value) { return keyedAttribute(this, attribute, value); };
	for (const [Class, names] of [
		[view.HTMLImageElement, ['src', 'srcset']], [view.HTMLSourceElement, ['src', 'srcset']], [view.HTMLMediaElement, ['src']],
		[view.HTMLVideoElement, ['poster']], [view.HTMLTrackElement, ['src']], [view.HTMLInputElement, ['src']], [view.HTMLLinkElement, ['href']]
	] as const) for (const name of names) wrap(Class.prototype, name, address(name));

	const style = view.CSSStyleDeclaration.prototype;
	wrap(style, 'cssText', keyedStyle);
	const nativeProperty = style.setProperty, nativeRead = style.getPropertyValue;
	style.setProperty = function (name, value, priority) { nativeProperty.call(this, name, value ? keyedStyle(String(value)) : value, priority); };
	style.getPropertyValue = function (name) { return withoutKey(nativeRead.call(this, name)); };

	// Markup is read into a page that loads nothing, given the key there, and moved over.
	const html = Object.getOwnPropertyDescriptor(element, 'innerHTML')!;
	const inert = view.document.implementation.createHTMLDocument('');
	const fill = (root: ParentNode) => {
		for (const each of root.querySelectorAll(LOADS_BY_ITSELF)) {
			for (const name of [...Object.keys(LOADING), 'style']) {
				const value = nativeGet.call(each, name);
				const keyed = value && keyedAttribute(each, name, value);
				if (keyed && keyed !== value) nativeSet.call(each, name, keyed);
			}
		}
	};
	Object.defineProperty(element, 'innerHTML', {
		...html,
		get() { return withoutKey(html.get!.call(this)); },
		set(this: Element, markup: unknown) {
			const text = String(markup ?? '');
			if (![door?.origin, ...addresses].some((origin) => origin && text.includes(origin))) { html.set!.call(this, markup); return; }
			if (this instanceof view.HTMLTemplateElement) { html.set!.call(this, markup); fill(this.content); return; }
			const copy = inert.createElementNS(this.namespaceURI, this.localName);
			html.set!.call(copy, markup);
			fill(copy);
			this.replaceChildren(...copy.childNodes);
		}
	});
	wrap(element, 'outerHTML');
}

function hookReads(view: Window & typeof globalThis): void {
	for (const [Class, name] of [
		[view.Response, 'url'], [view.Request, 'url'], [view.XMLHttpRequest, 'responseURL'], [view.WebSocket, 'url'],
		[view.HTMLImageElement, 'currentSrc'], [view.HTMLMediaElement, 'currentSrc'], [view.Attr, 'value']
	] as const) wrap(Class.prototype, name);
	const serializer = view.XMLSerializer?.prototype, nativeSerialize = serializer?.serializeToString;
	if (nativeSerialize) serializer.serializeToString = function (node) { return withoutKey(nativeSerialize.call(this, node)); };
}

/** The browser part copies by itself what is drawn, addresses included. */
function hookCopies(view: Window & typeof globalThis): void {
	const doc = view.document;
	// The native text of the markup: here the key has to be seen.
	const drawn = Object.getOwnPropertyDescriptor(view.Element.prototype, 'innerHTML')!;
	const holdsKey = (node: Node | null) => door !== null && node instanceof view.Element && [node, ...node.querySelectorAll('*')].some((each) => rawHasKey(each));
	const clipboard = view.navigator.clipboard, nativeWrite = clipboard?.writeText;
	if (nativeWrite) clipboard.writeText = (text) => nativeWrite.call(clipboard, withoutKey(String(text)));

	/** What is selected as markup and as text, if a key is in it. */
	const selected = (): { html: string; text: string } | null => {
		const selection = view.getSelection();
		if (!door || !selection?.rangeCount || selection.isCollapsed) return null;
		const box = doc.implementation.createHTMLDocument('').createElement('div');
		box.append(selection.getRangeAt(0).cloneContents());
		if (!holdsKey(box)) return null;
		// The browser keeps words that nobody opened out of its own copies. This one is made here.
		const covers = box.querySelectorAll(CLOSED);
		for (const cover of covers) cover.remove();
		for (const unsaid of box.querySelectorAll(UNSAID)) unsaid.remove();
		// Not every browser leaves those words out of the text of a selection, so it is read from this copy.
		return { html: drawn.get!.call(box), text: withoutKey(covers.length ? copiedText(box) : selection.toString()) };
	};
	const onCopy = (event: ClipboardEvent) => {
		const copy = event.defaultPrevented || isField(event.target) ? null : selected();
		if (!copy || !event.clipboardData) return;
		event.clipboardData.setData('text/html', copy.html);
		event.clipboardData.setData('text/plain', copy.text);
		event.preventDefault();
		if (event.type === 'cut') doc.execCommand('delete');
	};
	view.addEventListener('copy', onCopy);
	view.addEventListener('cut', onCopy);
	view.addEventListener('dragstart', (event) => {
		const node = event.target;
		if (event.defaultPrevented || !event.dataTransfer || !door) return;
		if (node instanceof view.HTMLImageElement && rawHasKey(node)) {
			event.dataTransfer.setData('text/uri-list', node.src);
			event.dataTransfer.setData('text/plain', node.src);
			event.dataTransfer.setData('text/html', node.outerHTML);
			return;
		}
		// A card that is dragged says itself what it carries, whatever is selected.
		const copy = node instanceof view.Element && node.closest('[draggable="true"]') ? null : selected();
		if (!copy) return;
		event.dataTransfer.setData('text/html', copy.html);
		event.dataTransfer.setData('text/plain', copy.text);
	});
	// The webview's own menu offers "Copy image address" and would give the address as it is loaded.
	view.addEventListener('contextmenu', (event) => {
		if (door && !event.defaultPrevented && event.composedPath().some((node) => node instanceof view.Element && isMedia(node) && rawHasKey(node))) event.preventDefault();
	});
}

const isField = (node: EventTarget | null): boolean => node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement;
const isMedia = (node: Element): boolean => /^(img|video|audio|picture|image)$/i.test(node.localName);
const nativeAttribute = typeof Element === 'undefined' ? null : Element.prototype.getAttribute;
function rawHasKey(element: Element): boolean {
	return door !== null && [...Object.keys(LOADING), 'style'].some((name) => nativeAttribute!.call(element, name)?.includes(door!.key));
}

function validDoor(value: unknown): TunnelDoor | null {
	const given = value as Partial<TunnelDoor> | null;
	return given && DOOR_ADDRESS.test(given.origin ?? '') && /^[0-9a-f]{64}$/.test(given.key ?? '')
		? { origin: given.origin!, key: given.key!, open: given.open === true, ...(given.visiting === true && { visiting: true }) } : null;
}

export function doorOf(status: TunnelStatus | null): TunnelDoor | null {
	return status?.connected ? validDoor({ origin: `http://127.0.0.1:${status.proxyPort}`, key: status.tunnelKey, open: status.openToLocalPrograms, visiting: status.visiting }) : null;
}

/** Use this door from now on, or none. */
export function useDoor(next: TunnelDoor | null): void {
	door = next;
	if (next) {
		keepAddress(next);
		hookRequests();
	}
	channel?.postMessage({ door: next });
}

/** The switch was changed while the tunnel runs. */
export function doorIsOpen(open: boolean): void {
	if (door) useDoor({ ...door, open });
}

let channel: BroadcastChannel | null = null;

const inTime = <T>(work: Promise<T>, ms: number): Promise<T | null> =>
	Promise.race([work, new Promise<null>((done) => setTimeout(() => done(null), ms))]);

/**
 * Before the page asks for anything. The main window gets the key from the app; a
 * window the app opened itself may not ask the app and gets it from the main
 * window, over a channel that only Wabi's own pages in this app can hear.
 *
 * `place` is the server the app opens with. Is it one of the tunnels' addresses, the
 * native part connects to it, if it keeps it as a place (`tailcat_open`).
 */
export async function installTunnelDoor(
	status: () => Promise<TunnelStatus>,
	main: boolean,
	place: { url: string | null; open: (port: number) => Promise<TunnelStatus | null>; end?: () => Promise<unknown> } = { url: null, open: async () => null },
	patience = OPENING_MS
): Promise<void> {
	addresses = readAddresses();
	if (addresses.size) hookRequests();
	if (typeof BroadcastChannel !== 'undefined') channel = new BroadcastChannel(CHANNEL);
	if (main) {
		if (channel) channel.onmessage = ({ data }) => { if (data?.ask === true) channel!.postMessage({ door }); };
		const port = place.url && addresses.has(place.url) ? Number(new URL(place.url).port) : 0;
		const opening = port ? place.open(port).catch((error) => { console.warn('[Private access] the place did not open:', error); return null; }) : null;
		const opened = opening && await inTime(opening, patience);
		let now = opened ?? await inTime(status().catch(() => null), PATIENCE_MS);
		if (now?.visiting) {
			// The page somebody was joining on is gone, and nobody else has a use for an invitation's key.
			await inTime(Promise.resolve(place.end?.()).catch(() => null), PATIENCE_MS);
			now = null;
		}
		useDoor(doorOf(now));
		// A slow computer needs longer than the page waits. The place is there as soon as its way is.
		if (!door) void opening?.then((late) => { if (!door && late) useDoor(doorOf(late)); });
		return;
	}
	if (!channel) return;
	const answer = new Promise<void>((done) => {
		channel!.onmessage = ({ data }) => {
			if (!data || !('door' in data)) return;
			door = validDoor(data.door);
			if (door) { keepAddress(door); hookRequests(); }
			done();
		};
	});
	// Without a tunnel in this app's past there is nothing to wait for.
	if (!addresses.size) return;
	channel.postMessage({ ask: true });
	await inTime(answer, 1000);
}
