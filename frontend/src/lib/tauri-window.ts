import { browser } from '$app/environment';
import { isDesktopTauri } from '$lib/tauri-platform';

async function getTauriWindow() {
	const { getCurrentWindow } = await import('@tauri-apps/api/window');
	return getCurrentWindow();
}

export async function listenForWindowStateChanges(callback: (state: 'maximized' | 'minimized' | 'normal') => void): Promise<() => void> {
	if (!browser || !isDesktopTauri()) return () => {};
	try {
		const window = await getTauriWindow();
		const { listen } = await import('@tauri-apps/api/event');
		const unlistenMaximized = await listen('tauri://window-state-changed', (event) => {
			const payload = event.payload as { state?: string };
			if (payload?.state === 'maximized') callback('maximized');
			else if (payload?.state === 'minimized') callback('minimized');
			else if (payload?.state === 'normal') callback('normal');
		});
		return unlistenMaximized;
	} catch (err) {
		console.warn('[TauriWindow] Failed to listen for window state changes:', err);
		return () => {};
	}
}