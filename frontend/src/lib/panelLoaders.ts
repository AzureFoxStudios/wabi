import type { WorkspacePanelComponentKey } from './workspacePanels';

type PanelModule = { default: unknown };

interface PanelLoader {
	load: () => Promise<PanelModule>;
	props?: Record<string, unknown>;
}

/**
 * Side panels, each in its own chunk. Showing People must not download the map, the 3D viewer
 * and the admin pages with it. People itself is not here: it is the panel most people have open,
 * so it arrives with the frame. A docked channel and an unknown add-on are drawn by the host.
 */
export const panelLoaders = {
	profile: { load: () => import('./components/ProfilePanel.svelte') },
	calls: { load: () => import('./components/CallsPanel.svelte') },
	watch: { load: () => import('./components/WatchView.svelte'), props: { compact: true } },
	dms: { load: () => import('./components/DMTab.svelte') },
	activity: { load: () => import('./components/NotificationsCenter.svelte') },
	notes: { load: () => import('./components/KeepNotesView.svelte'), props: { compact: true } },
	scratchpad: { load: () => import('./components/QuickScratchpad.svelte'), props: { embedded: true } },
	'whiteboard-layers': { load: () => import('./components/WhiteboardLayerPanel.svelte') },
	map: { load: () => import('./addons/server-map/MapAddonWorkspace.svelte'), props: { variant: 'compact' } },
	media: { load: () => import('./components/MediaAlbumsTab.svelte'), props: { variant: 'compact' } },
	admin: { load: () => import('./components/AdminTab.svelte') },
	'model-viewport': { load: () => import('./components/ModelViewportTab.svelte') },
	reader: { load: () => import('./components/ReaderTab.svelte') },
	'ffxiv-reference': { load: () => import('./components/FfxivReferencePanel.svelte') },
	transfers: { load: () => import('./components/TransferCenter.svelte') },
	code: { load: () => import('./components/lore/LoreCodePanel.svelte') },
	'planner-tasks': { load: () => import('./components/business/TaskPanel.svelte'), props: { compact: true } },
	wiki: { load: () => import('./components/WikiChannel.svelte') },
	forum: { load: () => import('./components/ForumChannel.svelte') },
	'game-sync': { load: () => import('./game-sync/GameSyncPanel.svelte') },
	'channel-chat': { load: () => import('./components/Chat.svelte') }
} satisfies Partial<Record<WorkspacePanelComponentKey, PanelLoader>>;

const arrived = new Map<string, unknown>();

/** The panel's component if it is already here, so a panel seen before never blinks. */
export function arrivedPanel(kind: string): unknown {
	return arrived.get(kind) ?? null;
}

export function panelProps(kind: string): Record<string, unknown> {
	return (panelLoaders as Record<string, PanelLoader>)[kind]?.props ?? {};
}

/** Loads a panel once. A failed download is not remembered, so asking again tries again. */
export async function loadPanel(kind: string): Promise<unknown> {
	const known = arrived.get(kind);
	if (known) return known;
	const entry = (panelLoaders as Record<string, PanelLoader>)[kind];
	if (!entry) return null;
	const module = await entry.load();
	arrived.set(kind, module.default);
	return module.default;
}
