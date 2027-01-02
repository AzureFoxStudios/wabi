import { get } from 'svelte/store';
import { currentChannel } from './channelStore';
import { centerDmChannelId } from './layoutStoreStates';
import { getServerUrl } from './serverUrl';
import { activeWorkspaceView } from './workspaceNavigationState';

/**
 * What stands in the middle right now, to compare with later: a link that took a moment to find its place
 * must not pull somebody away who opened another room, a private chat or a workspace meanwhile.
 */
export const whereNow = (): string => JSON.stringify([getServerUrl(), get(currentChannel), get(centerDmChannelId), get(activeWorkspaceView)]);
