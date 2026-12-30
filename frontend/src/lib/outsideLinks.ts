/**
 * Links, in the desktop app and the Android app.
 *
 * The app's window has no address bar and no way back, so another site must not
 * load in it, and `target="_blank"` does nothing there (on Android `MainActivity.kt`
 * sees to that). Web, mail and phone links
 * go to the person's own programs through the native `open_external_url`. A file
 * of a community stays in Wabi (`openUpload.ts`).
 *
 * What a save button saves goes through the system's save window. The browser
 * part of macOS throws a download away without a word when the app does not take
 * it (`wry`, `navigation_policy`), and on every system a save should look the same.
 * The Android app does the same with a download; there the share sheet takes it.
 */
import { bytesAt, rememberBlobUrls } from './fileLinks/localFiles';
import { realUrl } from './fileLinks/uploadLinks';
import { MAX_NATIVE_EXPORT_BYTES } from './workspaces/fileExportCore';
import { currentServer } from './fileLinks/uploadLinkStore';
import { addressForBrowser } from './tailcatConnection';
import { closedToOthers } from './tunnelDoor';
import { isUploadAddress, openUploadAndTell } from './openUpload';
import { getTauriPlatform } from './tauri-platform';

export type LinkPlace =
	/** Not ours to touch: our own page, an anchor, something made in the app (`blob:`). */
	| 'leave'
	/** A file of a community. Its address can be a key, so it goes to no other program as it is. */
	| 'file'
	/** `mailto:` and `tel:`: the system's own program. */
	| 'system'
	/** Any other kind. The window would show an error page in place of Wabi (`xmpp:`, `ftp:`), or what the link itself holds (`javascript:`, `data:`). */
	| 'refuse'
	/** An address of the private tunnel, which lets no other program in. */
	| 'tunnel'
	/** Another site. */
	| 'browser';

export function placeOf(url: URL, ownOrigin: string, isFile: (url: URL) => boolean = isUploadAddress): LinkPlace {
	if (url.protocol === 'mailto:' || url.protocol === 'tel:') return 'system';
	if (url.href.startsWith(`${ownOrigin}/`) || url.protocol === 'blob:') return 'leave';
	if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'refuse';
	if (isFile(url)) return 'file';
	return closedToOthers(url.href) ? 'tunnel' : 'browser';
}

type Deps = {
	open: (url: string) => Promise<unknown>;
	failed: (place: LinkPlace) => void;
	openFile: (url: string, options: { view?: boolean; save?: boolean; name?: string }) => Promise<void>;
	save?: (name: string, blob: Blob | Promise<Blob>) => Promise<void>;
	/** The most bytes `save` takes. */
	most?: number;
	isFile?: (url: URL) => boolean;
	server?: () => string;
};

/** There is no save window there: the share sheet takes files, of any size. */
const onAndroid = (): boolean => getTauriPlatform() === 'android';

async function openNatively(url: string): Promise<void> {
	const { invoke } = await import('@tauri-apps/api/core');
	await invoke('open_external_url', { url });
}

async function tellFailed(place: LinkPlace): Promise<void> {
	const [{ toast }, { _ }, { get }] = await Promise.all([import('./toast'), import('./i18n'), import('svelte/store')]);
	toast(get(_)(place === 'system' ? 'outside_link.system_failed' : place === 'refuse' ? 'outside_link.refused' : place === 'tunnel' ? 'outside_link.tunnel_closed' : 'outside_link.failed'), { tone: 'error' });
}

/** Save it and say how it went. */
async function saveAndTell(name: string, bytes: Blob | Promise<Blob>): Promise<void> {
	const { saveToComputer } = await import('./workspaces/fileExport');
	const phase = await Promise.resolve(bytes).then((blob) => saveToComputer(name, blob)).catch(() => 'error' as const);
	if (phase === 'cancelled') return;
	const [{ toast }, { _ }, { get }] = await Promise.all([import('./toast'), import('./i18n'), import('svelte/store')]);
	const done = phase === 'saved' ? 'file_saved' : phase === 'download-requested' ? 'file_downloads' : 'save_failed';
	toast(get(_)(done === 'save_failed' && onAndroid() ? 'phone_share.failed' : `outside_link.${done}`), done === 'save_failed' ? { tone: 'error' } : {});
}

export function installOutsideLinks(
	view: Window & typeof globalThis = window,
	deps: Deps = { open: openNatively, failed: (place) => void tellFailed(place), openFile: openUploadAndTell, save: saveAndTell, most: onAndroid() ? Infinity : undefined }
): () => void {
	const doc = view.document;
	const parse = (written: string): URL | null => {
		// `/uploads/x` is a file of the server, not of the app; the address can still wait for its link.
		const address = realUrl(written);
		try { return new URL(address.startsWith('/uploads/') ? currentServer() + address : address, doc.baseURI); } catch { return null; }
	};
	const place = (url: URL) => placeOf(url, view.location.origin, deps.isFile);
	/** "A page of ours in a new tab": no tab opens here, and the server has the same page for the browser. */
	const asOnServer = (url: URL): URL => {
		const own = `${view.location.origin}/`, server = (deps.server ?? currentServer)();
		if (!server || !url.href.startsWith(own) || url.href.split('#')[0] === doc.baseURI.split('#')[0]) return url;
		return parse(addressForBrowser(`${server}/${url.href.slice(own.length)}`)) ?? url;
	};
	const send = (url: URL, where: LinkPlace) => where === 'tunnel' ? deps.failed(where) : void deps.open(url.href).catch(() => deps.failed(where));

	/** A save button of the app: what it holds in memory, or a file that comes with the app. */
	const saves = (link: Element): boolean => {
		const name = link.getAttribute('download'), address = link.getAttribute('href');
		const url = name !== null && address && deps.save ? parse(address) : null;
		if (!url) return false;
		const known = bytesAt(url.href);
		// What is too big for the save window goes the browser's way, which works everywhere but on macOS.
		if (known && known.size > (deps.most ?? MAX_NATIVE_EXPORT_BYTES)) return false;
		if (!known && !savesFrom(url)) return false;
		void deps.save!(name || lastPart(url.pathname) || 'file', known ?? download(url));
		return true;
	};
	const lastPart = (path: string) => { const part = path.split('/').pop() ?? ''; try { return decodeURIComponent(part); } catch { return part; } };
	const isPage = (kind: string | null) => /^text\/html/i.test(kind ?? '');
	/** What the server made for saving, such as a file of a Lore project. Files of messages have a way of their own. */
	const fromServer = (url: URL): boolean => {
		const server = (deps.server ?? currentServer)();
		return server !== '' && url.href.startsWith(`${server}/api/`);
	};
	/** A file that comes with the app, or one of the server. `/api/` is never in the app: it would answer with its start page. */
	const savesFrom = (url: URL): boolean => fromServer(url) || (url.href.startsWith(`${view.location.origin}/`) && !/^\/(api|uploads)\//.test(url.pathname));
	const download = async (url: URL): Promise<Blob> => {
		const answer = await view.fetch(url.href);
		if (!answer.ok || (isPage(answer.headers.get('content-type')) && !fromServer(url) && !/\.html?$/i.test(url.pathname))) throw new Error('not there');
		return answer.blob();
	};
	rememberBlobUrls(view);
	// A link that never was in the page is clicked by code, and no listener hears that.
	const anchor = view.HTMLAnchorElement?.prototype, nativeClick = anchor?.click;
	if (anchor) anchor.click = function () { if (this.isConnected || !saves(this)) nativeClick.call(this); };

	/**
	 * A file or an address dropped where nothing takes it would open in place of
	 * Wabi. On Linux that also needs an answer to `dragenter`, and a file is only
	 * a `text/uri-list` there. A text field may take an address as text.
	 */
	function onDrop(event: DragEvent): void {
		const types = event.dataTransfer?.types ?? [];
		const field = (event.composedPath()[0] as Element | undefined)?.closest?.('input,textarea,[contenteditable]:not([contenteditable="false"])');
		if (event.defaultPrevented || !(types.includes('Files') || (types.includes('text/uri-list') && !field))) return;
		event.preventDefault();
		if (event.type === 'dragover') event.dataTransfer!.dropEffect = 'none';
	}

	function onClick(event: MouseEvent): void {
		// Middle click arrives as `auxclick`; the right button opens a menu.
		if (event.button !== (event.type === 'click' ? 0 : 1)) return;
		const link = event.composedPath().find((node) => (node as Element).matches?.('a[href],area[href]')) as Element | undefined;
		if (!link) return;
		if (event.type === 'click' && saves(link)) {
			event.preventDefault();
			return;
		}
		const written = parse(link.getAttribute('href')!);
		const target = link.getAttribute('target');
		const url = written && (target === '_blank' ? asOnServer(written) : written);
		const where = url && place(url);
		if (!url || !where || where === 'leave') return;
		// Saving a picture the app holds as `data:` shows nothing in the window.
		const download = link.getAttribute('download');
		if (where === 'refuse' && !(download !== null && url.protocol === 'data:')) {
			event.preventDefault();
			deps.failed(where);
			return;
		}
		// "Save this file": the browser part ignores that wish for a file of another
		// address, and the community's server is one here.
		if (download !== null && where !== 'file') return;
		if (target && Array.from(doc.querySelectorAll('iframe[name]')).some((frame) => frame.getAttribute('name') === target)) return;
		// A new window never opens in the desktop app, so with this target the
		// link does nothing by itself, even when a handler stops the event before
		// it could be cancelled here.
		link.setAttribute('target', '_blank');
		// Every other handler goes first: what one of them cancelled is done.
		view.setTimeout(() => {
			if (event.defaultPrevented) return;
			if (where === 'file') void deps.openFile(url.href, download === null ? {} : { save: true, name: download || undefined });
			else send(url, where);
		}, 0);
	}

	const windowOpen = view.open;
	view.open = function (address?: string | URL, target?: string, features?: string) {
		const url = address ? parse(String(address)) : null;
		// Its address is a key for that file, so it goes to no other program.
		if (url && fromServer(url) && deps.save) {
			void deps.save(lastPart(url.searchParams.get('path') ?? url.pathname) || 'file', download(url));
			return null;
		}
		const where = url && place(url);
		if (!url || !where || where === 'leave') return windowOpen.call(view, address, target, features);
		// `_self` and its like would put the other site in the app's window.
		if (where === 'refuse') deps.failed(where);
		else if (where === 'file') void deps.openFile(url.href, { view: false });
		else send(url, where);
		return null;
	};

	// Before the page's own handlers: one that stops the event must not hide it.
	view.addEventListener('click', onClick, true);
	view.addEventListener('auxclick', onClick, true);
	for (const type of ['dragenter', 'dragover', 'drop'] as const) view.addEventListener(type, onDrop);
	return () => {
		for (const type of ['dragenter', 'dragover', 'drop'] as const) view.removeEventListener(type, onDrop);
		if (anchor) anchor.click = nativeClick!;
		view.removeEventListener('click', onClick, true);
		view.removeEventListener('auxclick', onClick, true);
		view.open = windowOpen;
	};
}
