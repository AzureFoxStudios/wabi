/**
 * What a companion panel's frame needs to know about the page: the count beside its title, and
 * whether (and where) "Open in center stage" can take it. Shared by the dock's frame and by a
 * panel's floating window, so both act on the same thing.
 */
import { derived, get } from 'svelte/store';
import { channels, currentChannel } from '$lib/channelStore';
import { channelUnreadCounts } from '$lib/socket';
import { selectedDmChannelId } from '$lib/layoutStoreStates';
import { openNotesSurface } from '$lib/notesWorkspace';
import { watchingChannel } from '$lib/watchPresence';
import {
	panelChannelChoice,
	panelChannelPicking,
	panelChannelShown,
	panelFrameCounts,
	type WorkspacePanelManifest
} from '$lib/workspacePanels';

const dmUnread = derived([channels, channelUnreadCounts], ([$channels, $channelUnreadCounts]) =>
	$channels
		.filter((ch) => ch.type === 'dm' || ch.type === 'group')
		.reduce((sum, ch) => sum + (Number($channelUnreadCounts[ch.id]) || 0), 0)
);

/** The count beside a title: what the panel published (People), or the DMs' unread total. */
export const panelCount = derived([panelFrameCounts, dmUnread], ([$panelFrameCounts, $dmUnread]) =>
	(panel: WorkspacePanelManifest): string | null => {
		const published = $panelFrameCounts[panel.id];
		if (published !== undefined) return String(published);
		if (panel.id === 'dms' && $dmUnread > 0) return `${$dmUnread > 99 ? '99+' : $dmUnread} unread`;
		return null;
	}
);

/** The channel the companion shows (what WorkspacePanelHost renders), never a stale stored choice. */
export const stageChannelFor = derived(
	[panelChannelChoice, panelChannelPicking, channels, currentChannel],
	([$panelChannelChoice, $panelChannelPicking, $channels, $currentChannel]) =>
		(panel: WorkspacePanelManifest): string | null => {
			if (panel.component !== 'wiki' && panel.component !== 'forum') return null;
			return panelChannelShown(panel.component, $panelChannelChoice, $panelChannelPicking, $channels, $currentChannel);
		}
);

export const canOpenInStage = derived([stageChannelFor, watchingChannel], ([$stageChannelFor, $watchingChannel]) =>
	(panel: WorkspacePanelManifest): boolean => {
		if (!panel.opensInStage) return false;
		if (panel.component === 'watch') return Boolean($watchingChannel);
		if (panel.component === 'wiki' || panel.component === 'forum') return Boolean($stageChannelFor(panel));
		return true;
	}
);

/**
 * Center stage opens what this panel shows. Every route asks MainLayout to keep the companion:
 * only this panel leaves it, and the caller does that. False when there is nothing to open.
 */
export function sendPanelToStage(panel: WorkspacePanelManifest): boolean {
	if (panel.component === 'notes') {
		openNotesSurface();
		return true;
	}
	if (panel.component === 'activity') {
		window.dispatchEvent(new CustomEvent('wabi:navigate', { detail: { view: 'notifications' } }));
		return true;
	}
	if (panel.component === 'dms') {
		const channelId = get(selectedDmChannelId);
		const detail = channelId ? { view: 'dm', channelId, preserveRightPanel: true } : { view: 'dm', preserveRightPanel: true };
		window.dispatchEvent(new CustomEvent('wabi:navigate', { detail }));
		return true;
	}
	if (panel.component === 'watch') {
		void import('$lib/watchTogether').then((watch) => watch.onStage());
		return true;
	}
	const channelId = get(stageChannelFor)(panel);
	if (!channelId) return false;
	window.dispatchEvent(new CustomEvent('wabi:navigate', { detail: { view: 'chat', channelId, preserveRightPanel: true } }));
	return true;
}
