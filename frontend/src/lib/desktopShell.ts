/**
 * The desktop app's own controls: zoom, fullscreen, what closing the window does, and updates.
 * One copy of that state, read by the titlebar's Wabi menu and by Settings › Desktop app, so a
 * change made in one is already true in the other.
 */
import { get, writable } from 'svelte/store';
import { invoke } from '@tauri-apps/api/core';

export type DesktopAction =
	| 'settings' | 'quit' | 'minimize' | 'hide' | 'fullscreen' | 'logs' | 'about'
	| 'zoom-in' | 'zoom-out' | 'zoom-reset' | 'zoom-level'
	/** An exact size in percent (uiSize.ts). */
	| `zoom-to-${number}`;

export type UpdateState =
	| { kind: 'idle' }
	| { kind: 'checking' }
	| { kind: 'current' }
	| { kind: 'available'; version: string }
	| { kind: 'downloading'; version: string }
	/** `version` stays set when an install failed, so it can be tried again. */
	| { kind: 'failed'; reason: string; version?: string };

export interface DesktopShellState {
	/** True once the native side has answered; the controls mean nothing before that. */
	ready: boolean;
	version: string;
	zoom: number;
	fullscreen: boolean;
	/** Closing the window quits, instead of leaving Wabi running in the background. */
	quitOnClose: boolean;
	devBuilds: boolean;
	update: UpdateState;
	error: string;
}

export const MIN_ZOOM = 0.5;
export const MAX_ZOOM = 3;

export const desktopShell = writable<DesktopShellState>({
	ready: false, version: '', zoom: 1, fullscreen: false, quitOnClose: false, devBuilds: false,
	update: { kind: 'idle' }, error: ''
});

const patch = (change: Partial<DesktopShellState>) => desktopShell.update((state) => ({ ...state, ...change }));

export function reportDesktopError(error: unknown): void {
	patch({ error: String(error) });
}

/** Read the native side's current choices. Throws when the bridge does not answer. */
export async function loadDesktopShell(): Promise<void> {
	const { getVersion } = await import('@tauri-apps/api/app');
	const [version, zoom, quitOnClose, devBuilds] = await Promise.all([
		getVersion(),
		invoke<number>('desktop_action', { action: 'zoom-level' }),
		invoke<boolean>('desktop_close_behavior'),
		// Builds without the updater have no channel to report.
		invoke<boolean>('desktop_update', { action: 'channel' }).catch(() => false)
	]);
	patch({ version, zoom, quitOnClose, devBuilds, ready: true });
}

export async function desktopAction(action: DesktopAction): Promise<void> {
	patch({ error: '' });
	try {
		patch({ zoom: await invoke<number>('desktop_action', { action }) });
	} catch (error) {
		reportDesktopError(error);
	}
}

export async function setQuitOnClose(quitOnClose: boolean): Promise<void> {
	patch({ error: '' });
	try {
		patch({ quitOnClose: await invoke<boolean>('desktop_close_behavior', { quitOnClose }) });
	} catch (error) {
		reportDesktopError(error);
	}
}

export async function setDevBuilds(wanted: boolean): Promise<void> {
	patch({ error: '' });
	try {
		const devBuilds = await invoke<boolean>('desktop_update', { action: wanted ? 'channel-dev' : 'channel-stable' });
		// What was found on the other channel no longer applies.
		patch({ devBuilds, update: { kind: 'idle' } });
	} catch (error) {
		reportDesktopError(error);
	}
}

export const updateBusy = (update: UpdateState) => update.kind === 'checking' || update.kind === 'downloading';

export async function checkForUpdate(): Promise<void> {
	if (updateBusy(get(desktopShell).update)) return;
	patch({ update: { kind: 'checking' } });
	try {
		const found = await invoke<{ version: string } | null>('desktop_update', { action: 'check' });
		patch({ update: found ? { kind: 'available', version: found.version } : { kind: 'current' } });
	} catch (error) {
		patch({ update: { kind: 'failed', reason: String(error) } });
	}
}

/** On success the app restarts and this never resolves. */
export async function installUpdate(): Promise<void> {
	const { update } = get(desktopShell);
	const version = 'version' in update ? update.version : undefined;
	if (!version || updateBusy(update)) return;
	patch({ update: { kind: 'downloading', version } });
	try {
		await invoke('desktop_update', { action: 'install' });
	} catch (error) {
		patch({ update: { kind: 'failed', reason: String(error), version } });
	}
}

/**
 * Whether focus leaving the Wabi menu should close it. Only a move to a known element outside does:
 * `relatedTarget` is null while a pointer press is in progress (WebKit never focuses a pressed
 * button, and every engine passes through "nothing focused" first). Closing then took the menu away
 * between press and release, so the click landed on nothing. Presses outside close it separately.
 */
export function focusLeftMenu(next: EventTarget | null, menu: Node | undefined, trigger: Node | undefined): boolean {
	if (!next || !menu) return false;
	return !menu.contains(next as Node) && !trigger?.contains(next as Node);
}
