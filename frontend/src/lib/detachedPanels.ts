/**
 * Move a companion panel into a window of its own: a desktop window, or a pop-up on the web. The
 * window shows /detached, which reads its panel from the address (readDetachedPanel).
 */
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { brandName } from '$lib/branding';
import { channelIdOfPanel, channelPanelManifest } from './channelDockPanelIds';
import { liftPanel } from './layoutStoreRightPanel';
import { isMobile } from './layoutStoreStates';
import { getServerUrl, serverIsThisWindowsOnly } from './serverUrl';
import { isDesktopTauri, isMobileTauri } from './tauri-platform';
import type { Channel } from './socket-types';
import { windowsEnabled } from './motion/animationQuality';
import { toast } from './toast';
import { focusPanelWindow, openWindow } from './windowing/panelWindows';
import { getWorkspacePanelManifest, type WorkspacePanelManifest } from './workspacePanels';

/** Panels that work without the page around them. Calls and media stay with the page that runs them. */
const STANDALONE: ReadonlySet<string> = new Set(['users', 'dms', 'notes', 'scratchpad', 'planner-tasks', 'wiki', 'forum', 'map', 'channel-chat']);

type PanelKind = Pick<WorkspacePanelManifest, 'component' | 'source'>;
const standsAlone = (panel: PanelKind): boolean => panel.source === 'core' && STANDALONE.has(panel.component);

/**
 * Whether a window of its own would work, so that no menu offers one that does not. Settings › Layout
 * & panels "Keep panels inline" (on by itself on weak devices) rules them out, and so does a server
 * address that a new desktop window would not know. The phone app has one window, also on a wide tablet.
 */
export const canOpenDetachedPanel = (): boolean => get(windowsEnabled) && !(isDesktopTauri() && serverIsThisWindowsOnly()) && !isMobileTauri() && !onPhone();
/** A phone has one window. A narrow window on a computer can still open another. */
const onPhone = (): boolean => get(isMobile) && window.matchMedia('(pointer: coarse)').matches;

export function canOpenInWindow(panel: PanelKind): boolean {
	return standsAlone(panel) && canOpenDetachedPanel();
}

async function open(panel: WorkspacePanelManifest): Promise<boolean> {
	if (!canOpenInWindow(panel)) return false;
	if (focusPanelWindow(panel.id)) return true;
	const opened = await openWindow({
		panel: panel.id,
		server: getServerUrl(),
		title: `${panel.label} · ${brandName}`,
		wide: panel.component === 'map' || panel.component === 'channel-chat'
	});
	if (!opened) {
		toast(get(_)('panels.window_failed'), { tone: 'error' });
		return false;
	}
	// Only once it is open: a refused window must not cost the person their panel.
	liftPanel(panel.id);
	return true;
}

export async function openPanelWindow(panelId: string): Promise<boolean> {
	const panel = getWorkspacePanelManifest(panelId);
	return panel ? open(panel) : false;
}

export async function openChannelWindow(channel: Pick<Channel, 'id' | 'name'>): Promise<boolean> {
	const panel = channelPanelManifest(channel);
	return panel ? open(panel) : false;
}

/**
 * The panel and server a /detached address asks for, or null when it names nothing this build has.
 * Anyone can write such an address, so a channel is only called by its name once the page has it
 * from the server.
 */
export function readDetachedPanel(url: URL): { panel: WorkspacePanelManifest; server: string } | null {
	const panelId = url.searchParams.get('panel') || '';
	const channelId = channelIdOfPanel(panelId);
	const channel = channelId ? channelPanelManifest({ id: channelId, name: '' }) : null;
	const panel = channel ? { ...channel, label: get(_)('chat_header.channel_word') } : getWorkspacePanelManifest(panelId);
	return panel && standsAlone(panel) ? { panel, server: url.searchParams.get('server') || '' } : null;
}
