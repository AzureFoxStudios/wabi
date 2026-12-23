import { browser } from '$app/environment';
import { isDesktopTauri } from '$lib/tauri-platform';

export type DetachedPanelKind = 'channel-chat' | 'server-map' | 'workspace-panel';

export interface DetachedPanelState {
	kind: DetachedPanelKind;
	channelId?: string;
	channelName?: string;
	placeId?: string;
	panelId?: string; // for workspace-panel kind
}

function makeDetachedUrl(state: DetachedPanelState): string {
	const url = new URL('/detached', window.location.origin);
	url.searchParams.set('kind', state.kind);

	if (state.channelId) {
		url.searchParams.set('channelId', state.channelId);
	}

	if (state.channelName) {
		url.searchParams.set('channelName', state.channelName);
	}

	if (state.placeId) {
		url.searchParams.set('placeId', state.placeId);
	}

	if (state.panelId) {
		url.searchParams.set('panelId', state.panelId);
	}

	return url.toString();
}

/**
 * Whether a window of its own can open. The desktop app does not let its page
 * make windows, and a new window there would not know a sign-in that is not
 * remembered, so its menus do not offer one.
 */
export const canOpenDetachedPanel = (): boolean => !isDesktopTauri();

export async function openDetachedPanel(state: DetachedPanelState): Promise<void> {
	if (!browser) return;

	const url = makeDetachedUrl(state);

	if (!canOpenDetachedPanel()) return;

	window.open(
		url,
		`wabi-detached-${Date.now()}`,
		'popup=yes,width=1100,height=760,noopener,noreferrer'
	);
}

export function readDetachedPanelState(url: URL): DetachedPanelState | null {
	const kind = url.searchParams.get('kind');
	if (kind !== 'channel-chat' && kind !== 'server-map' && kind !== 'workspace-panel') return null;

	return {
		kind,
		channelId: url.searchParams.get('channelId') || undefined,
		channelName: url.searchParams.get('channelName') || undefined,
		placeId: url.searchParams.get('placeId') || undefined,
		panelId: url.searchParams.get('panelId') || undefined
	};
}

export function listenForDetachedWindowClose(callback: (panelId: string) => void): () => void {
	if (!browser) return () => {};

	// Tauri: listen for detached-window-closed event from child windows
	if (isDesktopTauri()) {
		let unlisten: (() => void) | null = null;
		import('@tauri-apps/api/event').then(({ listen }) => {
			listen('detached-window-closed', (event) => {
				const payload = event.payload as { panelId?: string };
				if (payload?.panelId) {
					callback(payload.panelId);
				}
			}).then((fn) => {
				unlisten = fn;
			});
		}).catch((err) => {
			console.warn('[DetachedPanel] Failed to listen for window close events:', err);
		});
		return () => {
			if (unlisten) unlisten();
		};
	}

	// Web: BroadcastChannel handles cross-tab state sync; nothing extra needed here
	return () => {};
}
