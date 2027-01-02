/**
 * Panels in windows of their own (desktop windows, or pop-ups on the web), seen from the main
 * window: which are open, bringing one forward, and lending them access tokens. The main window is
 * the only one that keeps and renews the session (api/authRefresh.ts says why).
 */
import { derived, get, writable, type Readable } from 'svelte/store';
import { isDesktopTauri } from '$lib/tauri-platform';
import { activeServerUrl, getServerUrl, leavingFor, normalizeServerUrl } from '$lib/serverUrl';
import { accountTokenSubject } from '$lib/apiRequest';
import { ensureFreshAccessToken, tryRefresh } from '$lib/api/authRefresh';
import { getAuthToken, getStoredDbUserId, isTemporaryGuestSession, onAuthSessionCleared } from '$lib/authSession';
import { askBeforeLeaving } from '$lib/askBeforeLeaving';
import { listenAsMain, tokenMark, type Reply, type ToMain } from './windowLink';
import { drawWindow } from './panelPage';
import { goOnIn, pressedWindow } from './panelPages';
import { keepPlace, type WindowPlace } from './windowPlaces';
import type { WorkspacePanelManifest } from '$lib/workspacePanels';

interface PanelWindow {
	id: string;
	panelId: string;
	server: string;
	reply: Reply;
	source: Window | null;
	/** This page draws it (panelPage.ts), so there is nobody to answer. */
	drawn?: Window;
}

const windows = writable<readonly PanelWindow[]>([]);
/** Panel ids showing in a window of their own right now. */
export const windowedIds: Readable<readonly string[]> = derived(windows, ($windows) => $windows.map((entry) => entry.panelId));

export function isWindowed(panelId: string): boolean {
	return get(windowedIds).includes(panelId);
}

/** Windows told to close. Only they may bring what was typed in them. */
const leaving = new Set<string>();
const forget = (id: string): void => {
	windows.update((all) => all.filter((entry) => entry.id !== id));
	void followed.get(id)?.then((stop) => stop());
	followed.delete(id);
};

/** Bring a panel's window to the front. False when it is not open after all. */
export function focusPanelWindow(panelId: string): boolean {
	const entry = get(windows).find((candidate) => candidate.panelId === panelId);
	if (!entry) return false;
	if (entry.source) {
		// A pop-up can close without a word (a crash, a killed tab).
		if (entry.source.closed) {
			forget(entry.id);
			return false;
		}
		entry.source.focus();
		return true;
	}
	void import('@tauri-apps/api/window').then(async ({ Window }) => {
		const target = await Window.getByLabel(entry.id);
		if (!target) return forget(entry.id);
		await target.unminimize().catch(() => undefined);
		await target.setFocus();
	}).catch((error) => console.warn('[panelWindows] Could not bring the window forward:', error));
	return true;
}

export function closePanelWindow(panelId: string): void {
	const entry = get(windows).find((candidate) => candidate.panelId === panelId);
	if (!entry) return;
	askToClose(entry.id, entry.reply);
}

function askToClose(id: string, reply: Reply): void {
	if (!get(windows).find((entry) => entry.id === id)?.drawn) leaving.add(id);
	reply({ type: 'close' });
	forget(id);
}

/** What was typed in a window that is about to close. It closes once this window has it. */
async function takeOver(message: Extract<ToMain, { type: 'drafts' }>, reply: Reply): Promise<void> {
	if (!leaving.has(message.id)) return;
	const [{ takeDrafts }, { composerDraftRealm }, { toast }, { _ }] = await Promise.all([import('./windowDrafts'), import('$lib/composerDraftState'), import('$lib/toast'), import('$lib/i18n')]);
	// Signed out meanwhile: the window keeps them.
	if (!leaving.has(message.id)) return;
	if (!takeDrafts(message.drafts)) return reply({ type: 'kept', why: message.drafts.realm === composerDraftRealm() ? 'busy' : 'other_account' });
	leaving.delete(message.id);
	reply({ type: 'close', taken: true });
	if (message.drafts.filesLeft > 0) toast(get(_)('panels.files_left'), { tone: 'info' });
}

/** An access token newer than the one that was refused, or null when there is none to give. */
async function lend(server: string, refused: string): Promise<{ token: string | null; ended: boolean; guest: boolean }> {
	const base = normalizeServerUrl(server);
	const held = base ? getAuthToken(base) : null;
	if (!base || !held) return { token: null, ended: true, guest: false };
	const guest = isTemporaryGuestSession(base);
	const wasCurrent = refused === tokenMark(held);
	const renewed = wasCurrent ? await tryRefresh(base) : await ensureFreshAccessToken(base, { skewMs: 3 * 60_000, timeoutMs: 12_000 });
	const token = getAuthToken(base);
	// A guest has nothing to renew with, so a refused guest token is the end of the visit.
	return { token: token && tokenMark(token) !== refused ? token : null, ended: !token || (guest && wasCurrent && !renewed), guest };
}

/** The save window for a file of a listed window. It belongs to this window, so this one comes forward for it. */
async function saveFor(message: Extract<ToMain, { type: 'save' }>, reply: Reply): Promise<void> {
	const entry = get(windows).find((candidate) => candidate.id === message.id);
	if (!entry || !isDesktopTauri()) return reply({ type: 'saved', request: message.request, result: null });
	reply({ type: 'saving', request: message.request });
	let result: unknown = null;
	try {
		await showMain();
		const { invoke } = await import('@tauri-apps/api/core');
		result = await invoke('workspace_export_file', { input: message.input });
	} catch {
		// The reason can hold a path, so it is not written down.
	}
	reply({ type: 'saved', request: message.request, result });
	focusPanelWindow(entry.panelId);
}

/** Puts a panel back beside the page (layoutStoreRightPanel's `dockPanel`). */
let beside: (panelId: string) => void = () => {};
/** Opens a page of the app in this window. */
let go: (href: string) => unknown = () => {};

/**
 * Answer the windows opened from here for as long as the app runs. `dock` puts a panel back beside
 * the page; `openNotes` shows the notes page, at one note when it is named; `openPage` follows a link.
 */
export function startPanelWindows(dock: (panelId: string) => void, openNotes?: (note?: { scopeId: string; noteId: string }) => void, openPage: typeof go = () => {}): () => void {
	let stop: (() => void) | null = null;
	let stopped = false;
	beside = dock;
	go = openPage;
	window.addEventListener('wabi:navigate', comeForward);
	// Long after the start, so that a window is there at once on a bad line too.
	const ahead = setTimeout(() => void frame().catch(() => undefined), 20_000);
	void listenAsMain((message, reply, source) => {
		if (message.type === 'token') {
			void lend(message.server, message.refused).then((answer) => reply({ type: 'token', request: message.request, ...answer }));
			return;
		}
		if (message.type === 'hello') {
			// Listed are only windows of what this one shows: a listed window stands in for its panel here.
			const base = normalizeServerUrl(message.server);
			if (base !== normalizeServerUrl(getServerUrl())) return reply({ type: 'elsewhere' });
			const held = base ? getAuthToken(base) : null;
			if (message.account !== undefined && held && accountTokenSubject(held) !== message.account) return reply({ type: 'ended', server: message.server });
			windows.update((all) => [...all.filter((entry) => entry.id !== message.id), { id: message.id, panelId: message.panelId, server: message.server, reply, source }]);
			// Opened before this window was loaded again.
			if (isDesktopTauri()) followPlace(message.id, message.panelId, message.server);
			return;
		}
		if (message.type === 'save') {
			void saveFor(message, reply);
			return;
		}
		if (message.type === 'place') {
			const entry = get(windows).find((candidate) => candidate.id === message.id);
			if (entry) keepPlace(placeScope(entry.server), entry.panelId, message.place);
			return;
		}
		if (message.type === 'drafts') {
			takeOver(message, reply).catch((error) => console.error('[panelWindows] What was typed stays in its window:', error));
			return;
		}
		if (message.type === 'navigate') {
			if (!get(windows).some((entry) => entry.id === message.id)) return;
			const { view, channelId, scopeId, noteId } = message.detail ?? {};
			if (view === 'notes' && openNotes) {
				openNotes(typeof scopeId === 'string' && typeof noteId === 'string' ? { scopeId, noteId } : undefined);
				void showMain();
				return;
			}
			if (view !== 'dm' && view !== 'chat') return;
			window.dispatchEvent(new CustomEvent('wabi:navigate', { detail: { view, ...(typeof channelId === 'string' ? { channelId } : {}), preserveRightPanel: true } }));
			void showMain();
			return;
		}
		const panelId = get(windows).find((entry) => entry.id === message.id)?.panelId;
		forget(message.id);
		if (message.type === 'bye') leaving.delete(message.id);
		if (message.type === 'dock' && panelId) {
			askToClose(message.id, reply);
			dock(panelId);
		}
		// It could not give away what was typed before. The panel is here already.
		else if (message.type === 'dock' && leaving.has(message.id)) reply({ type: 'close' });
	}).then((off) => { if (stopped) off(); else stop = off; })
		.catch((error) => console.warn('[panelWindows] Windows of their own are unavailable:', error));
	const stopEnding = onAuthSessionCleared((server) => {
		if (normalizeServerUrl(server) === normalizeServerUrl(getServerUrl())) leaving.clear();
		for (const entry of get(windows)) {
			if (normalizeServerUrl(entry.server) !== normalizeServerUrl(server)) continue;
			entry.reply({ type: 'ended', server });
			forget(entry.id);
		}
	});
	// This window goes to another server, or its own moved to another address.
	const goneTo = (url: string): void => {
		const server = normalizeServerUrl(url);
		for (const entry of get(windows)) {
			if (normalizeServerUrl(entry.server) === server) continue;
			entry.reply({ type: 'elsewhere' });
			forget(entry.id);
		}
	};
	const stopMoving = activeServerUrl.subscribe(goneTo);
	// Only once the page goes. A window that does not hear it any more asks the new page (roll call).
	const leavePage = (): void => { const next = get(leavingFor); if (next) goneTo(next); };
	window.addEventListener('pagehide', leavePage);
	return () => {
		stopped = true;
		clearTimeout(ahead);
		stop?.();
		stopEnding();
		stopMoving();
		window.removeEventListener('pagehide', leavePage);
		window.removeEventListener('wabi:navigate', comeForward);
		leaving.clear();
		// What this page draws goes with it. Windows with a page of their own find the next one.
		for (const entry of get(windows)) if (entry.drawn) entry.reply({ type: 'close' });
		windows.set([]);
	};
}

async function showMain(): Promise<void> {
	if (!isDesktopTauri()) return window.focus();
	const { getCurrentWindow } = await import('@tauri-apps/api/window');
	const main = getCurrentWindow();
	// Closed with its X it is only hidden.
	await main.show().catch(() => undefined);
	await main.unminimize().catch(() => undefined);
	await main.setFocus().catch(() => undefined);
}

/** What opens on the stage is in the main window: it comes forward when that was asked for in a panel's. */
export function comeForward(): void {
	if (pressedWindow() !== window) void showMain();
}

/** For what the app opens over the main window, like its save window: that one comes forward, and afterwards it goes on where it was asked for. */
export async function overMain<T>(run: () => Promise<T>): Promise<T> {
	const page = pressedWindow();
	if (page === window) return run();
	await showMain();
	try {
		return await run();
	} finally {
		const entry = get(windows).find((one) => one.drawn === page);
		// The main window hears that it has the focus again, and only then does the panel's.
		if (entry && focusPanelWindow(entry.panelId)) await new Promise((done) => { page.addEventListener('focus', done, { once: true }); setTimeout(done, 500); });
		goOnIn(page);
	}
}

/** Whose places these are: of the account signed in here. */
export const placeScope = (server: string): string => `${normalizeServerUrl(server)}#${getStoredDbUserId(server) ?? ''}`;

/** What a new window shows: a panel, of this server. */
interface PanelWindowRequest {
	panel: string;
	server: string;
	title: string;
	place: WindowPlace;
}

/** Desktop windows whose place is followed, with the way to stop. */
const followed = new Map<string, Promise<() => void>>();

/**
 * Desktop: remember where the app says a window stands. Its page tells the size itself
 * (detachedSession.ts) and may not ask for the place.
 */
function followPlace(id: string, panelId: string, server: string): void {
	if (followed.has(id)) return;
	const scope = placeScope(server);
	let timer: ReturnType<typeof setTimeout> | undefined;
	followed.set(id, import('@tauri-apps/api/event')
		.then(({ listen }) => listen<{ x: number; y: number }>('tauri://move', ({ payload: { x, y } }) => {
			clearTimeout(timer);
			// Windows puts a minimised window at -32000.
			if (x > -30_000 && y > -30_000) timer = setTimeout(() => keepPlace(scope, panelId, { x, y }), 250);
		}, { target: { kind: 'WebviewWindow', label: id } }))
		.catch((error) => {
			console.warn('[panelWindows] Will not hear where the window stands:', error);
			return () => {};
		}));
}

/** Something is typed and not sent. Known from the first window on that this page draws. */
let unsent = (): boolean => false;
/** Those windows go with this page, and a message that is being written lies nowhere but in it. */
askBeforeLeaving(() => get(windows).some((entry) => entry.drawn) && unsent());

const frame = async () => (await import('$lib/components/windowing/PanelWindowFrame.svelte')).default;

/**
 * A window of this page's own: nothing loads, nothing connects again. Resolves false where there is
 * none to draw in; `openWindow` opens one with a page of its own then. `lift` takes the panel off this page:
 * it has one copy, and the words typed in the old one are put down for the new.
 */
export async function drawPanelWindow(panel: WorkspacePanelManifest, title: string, place: WindowPlace, lift: () => void): Promise<boolean> {
	const server = getServerUrl(), scope = placeScope(server);
	let listed = '';
	const drawn = await drawWindow({
		title, place, content: frame, onopen: lift,
		props: (page, bar) => ({ panel, page, bar, ondock: () => { closePanelWindow(panel.id); beside(panel.id); } }),
		onplace: (now) => keepPlace(scope, panel.id, now),
		ongone: () => { if (listed) forget(listed); },
		onlink: (href) => { go(href); void showMain(); }
	});
	if (!drawn) return false;
	if (drawn.gone) return true;
	listed = drawn.id;
	void import('./windowDrafts').then(({ hasUnsent }) => { unsent = hasUnsent; }).catch((error) => console.warn('[panelWindows] Will not ask before this page goes:', error));
	// Whatever the reason (put back, signed out, another server): it closes.
	const reply: Reply = () => drawn.close();
	windows.update((all) => [...all, { id: drawn.id, panelId: panel.id, server, reply, source: isDesktopTauri() ? null : drawn.page, drawn: drawn.page }]);
	if (isDesktopTauri()) followPlace(drawn.id, panel.id, server);
	return true;
}

/** Open a window with a page of its own. Resolves false when the system or the browser refused. */
export async function openWindow(request: PanelWindowRequest): Promise<boolean> {
	if (isDesktopTauri()) {
		try {
			// This page may not make windows. The app makes this one kind (src-tauri/src/pop_out.rs) and says what it is called.
			const { invoke } = await import('@tauri-apps/api/core');
			const id = await invoke<string>('open_panel_window', { ...request });
			const { once } = await import('@tauri-apps/api/event');
			followPlace(id, request.panel, request.server);
			void once('tauri://destroyed', () => forget(id), { target: { kind: 'WebviewWindow', label: id } })
				.catch((error) => console.warn('[panelWindows] Will not hear when the window closes:', error));
			return true;
		} catch (error) {
			console.error('[panelWindows] The window could not be created:', error);
			return false;
		}
	}
	const url = new URL('/detached', window.location.origin);
	url.searchParams.set('panel', request.panel);
	url.searchParams.set('server', request.server);
	// The browser keeps it on a screen that is there by itself.
	const { width, height, x, y } = request.place;
	const size = `width=${width},height=${height}${x === undefined ? '' : `,left=${x},top=${y}`}`;
	// No noopener: this is our own page, it needs its line back here, and with it a blocked pop-up
	// could not be told from an open one.
	return Boolean(window.open(url, `detached-${crypto.randomUUID()}`, `popup=yes,${size}`));
}
