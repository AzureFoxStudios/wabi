/**
 * Keeps every file address in the page working, wherever it was drawn: message
 * pictures, avatars, emoji inside text, backgrounds, players, download links.
 *
 * It watches the whole document. While the server wants links it puts one on
 * each `/uploads` address as it appears, renews them before they run out, and
 * when a picture or player is refused it gives it one new link and lets it go on.
 * A picture that already shows is never loaded again. Text that is stored is
 * never touched; only what the browser is told to load.
 */
import { planResume, resumeAt } from './mediaResume';
import { isSmallUrl, isWaiting, linkEnd, plainUploadUrl, realUrl, smallUrl, uploadNameOf } from './uploadLinks';
import { currentServer, replacementUrl, serverOf, signUploadUrl, uploadLinks } from './uploadLinkStore';

const ATTRIBUTES = ['src', 'poster', 'href', 'xlink:href', 'srcset', 'style'];
const SELECTOR = ATTRIBUTES.filter((name) => name !== 'xlink:href').map((name) => `[${name}*="/uploads/"]`).join(',') + ',image,use';
const TICK_MS = 30_000;
const SAME_ADDRESS_TRIES = 8;
/** `url(…)` in a style, with or without quotes. Notes and other quoted texts are stepped over: a `url(…)` in one is no address. */
const STYLE_URL = /\/\*[^]*?(?:\*\/|$)|(url\(\s*)("[^"]*"|'[^']*'|[^\s"'()]+)(\s*\))|"[^"]*(?:"|$)|'[^']*(?:'|$)/gi;

/**
 * Every address an attribute holds, each as a whole, through `change`. Never a
 * part of one: `https://elsewhere.example/x,/uploads/a.png` is an address of
 * somebody else's site, and a link put into it would be handed to them.
 */
export function rewriteAddresses(attribute: string, value: string, change: (url: string) => string): string {
	if (attribute === 'style') {
		// An escape can hide where an address ends. The app writes none.
		if (value.includes('\\')) return value;
		return value.replace(STYLE_URL, (all, open?: string, address?: string, close?: string) => {
			if (!address?.includes('/uploads/')) return all;
			const quote = /^["']/.exec(address)?.[0] ?? '';
			return `${open}${quote}${change(quote ? address.slice(1, -1) : address)}${quote}${close}`;
		});
	}
	if (attribute === 'srcset') return value.replace(/(^|\s)(\S*[^\s,])/g, (all, before: string, address: string) => (address.includes('/uploads/') ? before + change(address) : all));
	return change(value);
}

/** What a page address means: `/uploads/x` is a file of the server in use. */
function absolute(address: string): string {
	return address.startsWith('/uploads/') ? `${currentServer()}${address}` : address;
}

function fresh(address: string): string {
	// Its link may be there by now, or the server needs none.
	if (isWaiting(address)) return signUploadUrl(absolute(realUrl(address)));
	const url = absolute(address);
	const server = serverOf(url);
	if (!server || !uploadLinks.isStale(server, url)) return address;
	const next = signUploadUrl(plainUploadUrl(url));
	return linkEnd(next) === null ? address : isSmallUrl(url) ? smallUrl(next) : next;
}

export function startUploadKeeper(root: Document = document): () => void {
	const view = root.defaultView!;
	/** A panel's window is drawn by the main one: what is in it was made here or there. */
	const isA = <K extends 'Element' | 'HTMLImageElement' | 'HTMLSourceElement' | 'HTMLMediaElement'>(node: unknown, kind: K): node is InstanceType<(typeof globalThis)[K]> =>
		node instanceof view[kind] || (view !== window && node instanceof window[kind]);
	/** Errors this file raised itself, for the part of the app that shows them. */
	const passed = new WeakSet<Event>();
	/** Players somebody pressed play on, whose data did not come. */
	const wanted = new WeakSet<Element>();
	/** How often an element was given the same address again after it failed. */
	const again = new WeakMap<Element, { address: string; times: number }>();

	/** A picture or player that shows something keeps its address. */
	function isShowing(element: Element): boolean {
		if (isA(element, 'HTMLImageElement')) return element.complete && element.naturalWidth > 0;
		if (isA(element, 'HTMLSourceElement')) return !!element.parentElement && isShowing(element.parentElement);
		if (isA(element, 'HTMLMediaElement')) return element.readyState > 0 && !element.error;
		return false;
	}

	function update(element: Element, name: string): void {
		const value = element.getAttribute(name);
		if (!value || !value.includes('/uploads/')) return;
		if ((name === 'src' || name === 'srcset') && !isWaiting(value) && isShowing(element)) return;
		// A player that broke is put right by `onError`, which knows where it was.
		const player = name === 'src' ? element.closest('video, audio') as HTMLMediaElement | null : null;
		if (player?.error) return;
		const next = rewriteAddresses(name, value, fresh);
		if (next === value) return;
		element.setAttribute(name, next);
		// A player looks at its <source> once; it does not notice a new address there.
		if (isA(element, 'HTMLSourceElement')) player?.load();
	}

	function look(node: Node): void {
		if (!isA(node, 'Element')) return;
		for (const element of [node, ...Array.from(node.querySelectorAll(SELECTOR))]) {
			for (const name of ATTRIBUTES) if (element.hasAttribute(name)) update(element, name);
		}
	}

	const observer = new view.MutationObserver((changes) => {
		for (const change of changes) {
			if (change.type === 'attributes') update(change.target as Element, change.attributeName!);
			else change.addedNodes.forEach(look);
		}
	});
	observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ATTRIBUTES });

	/** File names now in the page, by server. */
	function inUse(): Map<string, Set<string>> {
		const names = new Map<string, Set<string>>();
		for (const element of Array.from(root.querySelectorAll(SELECTOR))) {
			for (const attribute of ATTRIBUTES) {
				const value = element.getAttribute(attribute);
				if (!value?.includes('/uploads/')) continue;
				rewriteAddresses(attribute, value, (address) => {
					const url = absolute(realUrl(address));
					const server = serverOf(url);
					const name = server && uploadNameOf(url.slice(server.length));
					if (server && name) names.set(server, (names.get(server) ?? new Set()).add(name));
					return address;
				});
			}
		}
		return names;
	}

	async function tick(): Promise<void> {
		await Promise.all([...inUse()].map(([server, names]) => uploadLinks.renew(server, names)));
	}

	function onError(event: Event): void {
		const target = event.target;
		if (passed.has(event) || !isA(target, 'Element')) return;
		// A player that breaks while it plays reports itself, not its <source>.
		const element = isA(target, 'HTMLMediaElement') && !target.hasAttribute('src')
			? [...Array.from(target.querySelectorAll('source'))].find((source) => source.src === target.currentSrc) ?? target
			: target;
		const player = element.closest('video, audio') as HTMLMediaElement | null;
		const attribute = ['src', 'href', 'xlink:href'].find((name) => element.getAttribute(name)?.includes('/uploads/'));
		const value = attribute && element.getAttribute(attribute);
		if (!attribute || !value) return;
		const url = isWaiting(value) ? value : absolute(value);
		const server = serverOf(realUrl(url));
		if (!server || uploadLinks.mode(server) === 'old') return;
		// Held back until it is known whether a new link helps.
		event.stopImmediatePropagation();
		const plan = player && planResume({ currentTime: player.currentTime, paused: player.paused, ended: player.ended, wantsToPlay: wanted.has(player) || player.autoplay });
		void replacementUrl(url).then((next) => {
			// Something else is shown there by now.
			if (element.getAttribute(attribute) !== value) return;
			const before = again.get(element);
			const times = next !== url ? 0 : before?.address === url ? before.times + 1 : 1;
			again.set(element, { address: url, times });
			if (!next || times > SAME_ADDRESS_TRIES) {
				const failed = new view.Event('error');
				passed.add(failed);
				target.dispatchEvent(failed);
			} else if (player && plan) {
				resumeAt(player, plan, () => element.setAttribute(attribute, next));
			} else {
				element.setAttribute(attribute, next);
			}
		});
	}

	/** The empty picture is not what somebody waits for. */
	const onLoad = (event: Event) => {
		if (isA(event.target, 'HTMLImageElement') && isWaiting(event.target.src)) event.stopImmediatePropagation();
	};
	const onPlay = (event: Event) => { if (isA(event.target, 'Element')) wanted.add(event.target); };
	const onPause = (event: Event) => {
		const player = event.target as HTMLMediaElement;
		// A player that broke pauses by itself; only a person's pause counts.
		if (!player.error) wanted.delete(player);
	};
	/** A link somebody is about to open, or to copy from the browser's menu. */
	const onPoint = (event: Event) => {
		const link = isA(event.target, 'Element') ? event.target.closest('a[href*="/uploads/"]') : null;
		if (link) update(link, 'href');
	};
	const onVisible = () => { if (root.visibilityState === 'visible') void tick(); };

	const captured: [string, (event: Event) => void][] = [
		['error', onError], ['play', onPlay], ['pause', onPause], ['pointerdown', onPoint], ['focusin', onPoint], ['click', onPoint]
	];
	for (const [name, listener] of captured) view.addEventListener(name, listener, true);
	// Loading a picture is not told to the window, only to the document.
	root.addEventListener('load', onLoad, true);
	root.addEventListener('visibilitychange', onVisible);
	view.addEventListener('online', onVisible);
	const timer = view.setInterval(() => void tick(), TICK_MS);
	const stop = uploadLinks.onChange(() => look(root.documentElement));
	look(root.documentElement);

	return () => {
		observer.disconnect();
		for (const [name, listener] of captured) view.removeEventListener(name, listener, true);
		root.removeEventListener('load', onLoad, true);
		root.removeEventListener('visibilitychange', onVisible);
		view.removeEventListener('online', onVisible);
		view.clearInterval(timer);
		stop();
	};
}

type RulesSocket = { on: (event: string, fn: () => void) => void; off: (event: string, fn: () => void) => void };

/**
 * Listen for the owner changing the file rules: forget the links of that server
 * and ask again for what is on the screen.
 */
export function followFileRules(socket: { subscribe: (run: (socket: RulesSocket | null) => void) => () => void }): () => void {
	const EVENT = 'upload-links-updated';
	let bound: RulesSocket | null = null;
	let changed = () => {};
	const stop = socket.subscribe((next) => {
		if (next === bound) return;
		bound?.off(EVENT, changed);
		bound = next ?? null;
		const server = currentServer();
		changed = () => {
			uploadLinks.clear(server);
			window.dispatchEvent(new Event('online'));
		};
		bound?.on(EVENT, changed);
	});
	return () => {
		stop();
		bound?.off(EVENT, changed);
		bound = null;
	};
}
