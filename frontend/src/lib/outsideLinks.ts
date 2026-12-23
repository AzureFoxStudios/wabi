/**
 * Links to other sites, in the desktop app only.
 *
 * The app's window has no address bar and no way back, so another site must not
 * load in it, and `target="_blank"` does nothing there. Both go to the person's
 * own browser through the native `open_external_url`.
 */
import { linkEnd, uploadNameOf } from './fileLinks/uploadLinks';
import { serverOf, uploadLinks } from './fileLinks/uploadLinkStore';

export type LinkPlace =
	/** Not ours to touch: our own page, an anchor, `mailto:`, `blob:`, … */
	| 'leave'
	/** A file whose address is a key. It neither goes to another program nor replaces the app. */
	| 'keep'
	/** Another site. */
	| 'browser';

/** Whether this address opens a file only for people who are let in, so that it must stay here. */
function isGuardedFile(url: URL): boolean {
	if (linkEnd(url.href) !== null) return true;
	const server = serverOf(url.href);
	return !!server && uploadNameOf(url.href.slice(server.length)) !== null && !['open', 'old'].includes(uploadLinks.mode(server));
}

export function placeOf(url: URL, ownOrigin: string, guarded: (url: URL) => boolean = isGuardedFile): LinkPlace {
	if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin === ownOrigin) return 'leave';
	return guarded(url) ? 'keep' : 'browser';
}

type Deps = {
	open: (url: string) => Promise<unknown>;
	failed: () => void;
	guarded?: (url: URL) => boolean;
};

async function openNatively(url: string): Promise<void> {
	const { invoke } = await import('@tauri-apps/api/core');
	await invoke('open_external_url', { url });
}

async function tellFailed(): Promise<void> {
	const [{ toast }, { _ }, { get }] = await Promise.all([import('./toast'), import('./i18n'), import('svelte/store')]);
	toast(get(_)('outside_link.failed'), { tone: 'error' });
}

export function installOutsideLinks(
	view: Window & typeof globalThis = window,
	deps: Deps = { open: openNatively, failed: () => void tellFailed() }
): () => void {
	const doc = view.document;
	const parse = (address: string): URL | null => {
		try { return new URL(address, doc.baseURI); } catch { return null; }
	};
	const place = (url: URL) => placeOf(url, view.location.origin, deps.guarded);
	const send = (url: URL) => void deps.open(url.href).catch(deps.failed);

	function onClick(event: MouseEvent): void {
		// Middle click arrives as `auxclick`; the right button opens a menu.
		if (event.button !== (event.type === 'click' ? 0 : 1)) return;
		const link = event.composedPath().find((node) => (node as Element).matches?.('a[href],area[href]')) as Element | undefined;
		if (!link || link.hasAttribute('download')) return;
		const url = parse(link.getAttribute('href')!);
		const where = url && place(url);
		if (!url || !where || where === 'leave') return;
		const target = link.getAttribute('target');
		if (target && Array.from(doc.querySelectorAll('iframe[name]')).some((frame) => frame.getAttribute('name') === target)) return;
		// A new window never opens in the desktop app, so with this target the
		// link does nothing by itself, even when a handler stops the event before
		// it could be cancelled here.
		link.setAttribute('target', '_blank');
		if (where === 'keep') return;
		// Every other handler goes first: what one of them cancelled is done.
		view.setTimeout(() => { if (!event.defaultPrevented) send(url); }, 0);
	}

	const windowOpen = view.open;
	view.open = function (address?: string | URL, target?: string, features?: string) {
		const url = address ? parse(String(address)) : null;
		const where = url && place(url);
		if (!url || !where || where === 'leave') return windowOpen.call(view, address, target, features);
		// `_self` and its like would put the other site in the app's window.
		if (where === 'browser') send(url);
		return null;
	};

	// Before the page's own handlers: one that stops the event must not hide it.
	view.addEventListener('click', onClick, true);
	view.addEventListener('auxclick', onClick, true);
	return () => {
		view.removeEventListener('click', onClick, true);
		view.removeEventListener('auxclick', onClick, true);
		view.open = windowOpen;
	};
}
