/**
 * Panels in windows of their own (desktop windows, or pop-ups on the web), seen from the main
 * window: which are open, bringing one forward, and lending them access tokens. The main window is
 * the only one that keeps and renews the session (api/authRefresh.ts says why).
 */
import { derived, get, writable, type Readable } from 'svelte/store';
import { isDesktopTauri } from '$lib/tauri-platform';
import { getServerUrl, normalizeServerUrl } from '$lib/serverUrl';
import { accountTokenSubject } from '$lib/apiRequest';
import { ensureFreshAccessToken, tryRefresh } from '$lib/api/authRefresh';
import { getAuthToken, isTemporaryGuestSession, onAuthSessionCleared } from '$lib/authSession';
import { listenAsMain, tokenMark, type Reply } from './windowLink';

interface PanelWindow {
	id: string;
	panelId: string;
	server: string;
	reply: Reply;
	source: Window | null;
}

const windows = writable<readonly PanelWindow[]>([]);
/** Panel ids showing in a window of their own right now. */
export const windowedIds: Readable<readonly string[]> = derived(windows, ($windows) => $windows.map((entry) => entry.panelId));

export function isWindowed(panelId: string): boolean {
	return get(windowedIds).includes(panelId);
}

const forget = (id: string): void => windows.update((all) => all.filter((entry) => entry.id !== id));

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
	void import('@tauri-apps/api/webviewWindow').then(async ({ WebviewWindow }) => {
		const target = await WebviewWindow.getByLabel(entry.id);
		if (!target) return forget(entry.id);
		await target.unminimize().catch(() => undefined);
		await target.setFocus();
	}).catch((error) => console.warn('[panelWindows] Could not bring the window forward:', error));
	return true;
}

export function closePanelWindow(panelId: string): void {
	const entry = get(windows).find((candidate) => candidate.panelId === panelId);
	if (!entry) return;
	entry.reply({ type: 'close' });
	forget(entry.id);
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

/**
 * Answer the windows opened from here for as long as the app runs. `dock` puts a panel back beside
 * the page; `openNotes` shows the notes page, at one note when it is named.
 */
export function startPanelWindows(dock: (panelId: string) => void, openNotes?: (note?: { scopeId: string; noteId: string }) => void): () => void {
	let stop: (() => void) | null = null;
	let stopped = false;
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
		if (message.type === 'dock' && panelId) {
			reply({ type: 'close' });
			dock(panelId);
		}
	}).then((off) => { if (stopped) off(); else stop = off; })
		.catch((error) => console.warn('[panelWindows] Windows of their own are unavailable:', error));
	const stopEnding = onAuthSessionCleared((server) => {
		for (const entry of get(windows)) {
			if (normalizeServerUrl(entry.server) !== normalizeServerUrl(server)) continue;
			entry.reply({ type: 'ended', server });
			forget(entry.id);
		}
	});
	return () => {
		stopped = true;
		stop?.();
		stopEnding();
		windows.set([]);
	};
}

async function showMain(): Promise<void> {
	if (!isDesktopTauri()) return window.focus();
	const { getCurrentWindow } = await import('@tauri-apps/api/window');
	await getCurrentWindow().setFocus().catch(() => undefined);
}

/** Open the window itself. Resolves false when the system or the browser refused. */
export async function openWindow(url: string, title: string, size: { width: number; height: number }): Promise<boolean> {
	const id = `detached-${crypto.randomUUID()}`;
	if (isDesktopTauri()) {
		const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
		return new Promise((resolve) => {
			const created = new WebviewWindow(id, { url, title, ...size, minWidth: 300, minHeight: 320, focus: true, center: true });
			void created.once('tauri://created', () => resolve(true));
			void created.once('tauri://destroyed', () => forget(id));
			void created.once('tauri://error', (event) => {
				console.error('[panelWindows] The window could not be created:', event.payload);
				resolve(false);
			});
		});
	}
	// No noopener: this is our own page, it needs its line back here, and with it a blocked pop-up
	// could not be told from an open one.
	return Boolean(window.open(url, id, `popup=yes,width=${size.width},height=${size.height}`));
}
