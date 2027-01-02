/**
 * A panel in a window of its own, drawn by this page (panelPages.ts says how the two go together).
 * The desktop app makes the window itself: the page says which one comes, then opens it, and Rust
 * answers (src-tauri/src/pop_out.rs). Any other window that wants to show a part of Wabi goes through the same door.
 */
import { mount, tick, unmount, type Component } from 'svelte';
import type { Window as NativeWindow } from '@tauri-apps/api/window';
import { isDesktopTauri } from '$lib/tauri-platform';
import { neverAPhone } from './ownWindow';
import { joinPage, openBlank } from './panelPages';
import type { WindowPlace } from './windowPlaces';

export interface DrawnWindow {
	/** What the system calls it in the app; any other name on the web. */
	id: string;
	page: Window;
	/** Takes down what it shows, then the window. Words typed in it are kept like those of a closed panel. */
	close: () => void;
	/** Somebody closed it before it was drawn. */
	gone: boolean;
}
/** What its header needs to be the title bar. In the app this page's window comes without the system's. */
export interface OwnBar {
	/** Asked from here: what the window itself asks arrives as the main window's on Linux. */
	native: NativeWindow;
	close: () => void;
}
interface Wish<Props extends Record<string, unknown>> {
	title: string;
	place: WindowPlace;
	/** What it shows. Asked for once the window is there, because a browser opens one only right after a press. */
	content: () => Promise<Component<Props>>;
	props: (page: Document, bar?: OwnBar) => Props;
	/** There is a window for it. What shows it until now goes before it is drawn there. */
	onopen?: () => void;
	/** Its size, and on the web where it stands. The app says itself where it is. */
	onplace?: (place: WindowPlace) => void;
	/** It is closed, whoever did it. */
	ongone?: () => void;
	/** A link to a page of this app was pressed in it. */
	onlink: (href: string) => void;
}

/** The colour a panel stands on here. A new window is white until its first picture, and in a dark Wabi that is a flash. */
function ground(): { css: string; rgb: number[] } | null {
	const one = document.body.appendChild(document.createElement('i'));
	one.style.backgroundColor = 'var(--w-bg2)';
	const css = getComputedStyle(one).backgroundColor;
	one.remove();
	const canvas = document.createElement('canvas').getContext('2d');
	if (!canvas) return null;
	canvas.fillStyle = css;
	canvas.fillRect(0, 0, 1, 1);
	return { css, rgb: [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3) };
}

/** The app's window, or null where it draws none (macOS) or something went wrong. */
async function announce(title: string, place: WindowPlace, rgb?: number[]): Promise<string | null> {
	try {
		const { invoke } = await import('@tauri-apps/api/core');
		return await invoke<string>('announce_panel_window', { title, place, ground: rgb });
	} catch (error) {
		console.warn('[panelPage] The app draws no window from this page:', error);
		return null;
	}
}

/** A link of this app pressed in the panel belongs to the main window; the panel's would become a whole Wabi. */
const keepLinksOutside = (onlink: (href: string) => void) => (event: MouseEvent): void => {
	const link = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
	if (!link || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
	if (link.target || link.hasAttribute('download') || link.getAttribute('href')!.startsWith('#')) return;
	const url = new URL(link.getAttribute('href')!, location.href);
	if (!/^https?:$/.test(url.protocol) && url.origin !== location.origin) return;
	event.preventDefault();
	if (url.origin !== location.origin || url.pathname.startsWith('/uploads/')) { window.open(url.href, '_blank', 'noopener'); return; }
	onlink(url.href);
};

/** Resolves once it can be read, or was closed before that. Null when the system or the browser gives no window to draw in. */
export async function drawWindow<Props extends Record<string, unknown>>({ title, place, content, props, onopen, onplace, ongone, onlink }: Wish<Props>): Promise<DrawnWindow | null> {
	const native = isDesktopTauri(), colour = ground(), label = native ? await announce(title, place, colour?.rgb) : null;
	if (native && !label) return null;
	const where = place.x === undefined ? '' : `,left=${place.x},top=${place.y}`;
	// The app gives its window the size and place it was told above.
	const page = openBlank(native ? 'popup=yes' : `popup=yes,width=${place.width},height=${place.height}${where}`);
	if (!page) return null;
	const id = label ?? `drawn-${crypto.randomUUID()}`;
	const own = native ? import('@tauri-apps/api/window').then(({ Window }) => Window.getByLabel(id)) : null;
	own?.catch((error) => console.warn('[panelPage] The app does not know this window:', error));
	let takeDown: (() => void) | null = null, gone = false;

	const sayPlace = (): void => {
		// Filling the screen is no size to open in again. A minimised window has none.
		if (!onplace || page.closed || !page.innerWidth || !page.innerHeight || page.innerWidth >= page.screen.availWidth - 20) return;
		const size = { width: page.innerWidth, height: page.innerHeight };
		onplace(native ? size : { ...size, x: page.screenX, y: page.screenY });
	};
	const end = (): void => {
		if (gone) return;
		gone = true;
		takeDown?.();
		removeEventListener('pagehide', close);
		ongone?.();
	};
	function close(): void {
		sayPlace();
		end();
		if (own) void own.then((one) => one?.close()).catch((error) => console.warn('[panelPage] The window could not be closed:', error));
		else page!.close();
	}
	const draw = async (): Promise<void> => {
		const drawn = page.document;
		drawn.documentElement.setAttribute('data-panel-window', '');
		drawn.title = title;
		const { ready, stop } = joinPage(page);
		if (colour) drawn.documentElement.style.backgroundColor = colour.css;
		const phoneNever = neverAPhone(drawn);
		let app: Record<string, unknown> | null = null;
		let resized: ReturnType<typeof setTimeout> | undefined;
		const onresize = (): void => { clearTimeout(resized); resized = setTimeout(sayPlace, 250); };
		page.addEventListener('resize', onresize);
		// Nothing tells a page that its window was moved. Whoever moved it goes on somewhere else after that.
		page.addEventListener('blur', sayPlace);
		drawn.addEventListener('click', keepLinksOutside(onlink));
		takeDown = () => { takeDown = null; clearTimeout(resized); if (app) void unmount(app); app = null; phoneNever(); stop(); };
		const undone = takeDown;
		page.addEventListener('pagehide', () => {
			sayPlace();
			takeDown?.();
			// Closed, or loaded again: then it is blank and still this one's. A closing window takes a moment to say so.
			const look = (): void => {
				if (gone) return;
				if (page.closed) end();
				else if (page.document !== drawn && page.document.body) void draw().catch((error) => { console.error('[panelPage] The window could not be drawn again:', error); close(); });
				else setTimeout(look, 50);
			};
			setTimeout(look, 50);
		}, { once: true });
		const wait = drawn.body.appendChild(drawn.createElement('span'));
		wait.className = 'w-loadline';
		const [part, itself] = await Promise.all([content(), own]);
		wait.remove();
		// Closed or loaded again while that came.
		if (takeDown !== undone) return;
		app = mount(part, { target: drawn.body, props: props(drawn, itself ? { native: itself, close } : undefined) });
		await ready;
		drawn.documentElement.style.backgroundColor = '';
	};
	if (native) {
		void import('@tauri-apps/api/event').then(({ once }) => once('tauri://destroyed', end, { target: { kind: 'WebviewWindow', label: id } }))
			.catch((error) => console.warn('[panelPage] Will not hear when the window closes:', error));
	}
	// What draws it goes, so it goes too. In the app Rust sees to that (`close_drawn`).
	addEventListener('pagehide', close);
	onopen?.();
	await tick();
	try {
		await draw();
	} catch (error) {
		console.error('[panelPage] The window could not be drawn:', error);
		close();
		return null;
	}
	return { id, page, close, gone };
}
