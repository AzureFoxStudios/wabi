import { get } from 'svelte/store';
import { channels, switchChannel } from './channelStore';
import { groupMembership } from './groupAccess';
import { layoutStore } from './layoutStore';
import { isMobile } from './layoutStoreStates';

/**
 * Put a channel on the center stage: the one path for "the person chose this channel" (sidebar,
 * jump search, channel link, notification, feeds). `switchChannel` alone only selects the channel;
 * a private chat in the middle would stay on top of it, and people would write in the wrong place.
 *
 * Only the middle chat closes. A chat docked in the right panel is the person's own companion and
 * stays. On a phone the right panel covers the stage, so there it does close.
 */
export function openChannel(channelId: string): void {
	if (!channelId || !groupMembership.acceptsContent(channelId)) return;
	const type = get(channels).find((channel) => channel.id === channelId)?.type;
	const preserveRightPanel = !get(isMobile);
	if (type === 'dm' || type === 'group') {
		navigateShell({ view: 'dm', channelId, preserveRightPanel });
		return;
	}
	switchChannel(channelId);
	layoutStore.closeCenterDm();
	// MainLayout owns which view the stage shows (channel, conversation list, following feed,
	// calls, Planner and the other workspaces). `stage` asks it to put the channel in front.
	navigateShell({ view: 'chat', stage: 'channel', preserveRightPanel });
}

function navigateShell(detail: Record<string, unknown>): void {
	if (typeof window === 'undefined') return;
	window.dispatchEvent(new CustomEvent('wabi:navigate', { detail }));
}
