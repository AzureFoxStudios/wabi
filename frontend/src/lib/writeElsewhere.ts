/** Writing into a room that is not open here: forwarding a message, sharing a page. */
import { get } from 'svelte/store';
import { ensureChannelMembership } from './api/channelAccess';
import { channels } from './channelStore';
import { isLiveRoom } from './channelTypes';
import { isStoredRow } from './historyWindow';
import { channelMessages } from './messageStore';
import { isPrivateConversationType } from './privacy/privacyState';
import { connected } from './socketConnection';

/**
 * Only members write in a channel, and opening it is what makes somebody one. False when it does not open.
 * A private chat has its members already, and a room whose messages are here was opened before. Without a
 * connection the message waits first.
 */
export async function enterToWrite(channelId: string): Promise<boolean> {
	const type = get(channels).find((channel) => channel.id === channelId)?.type;
	if (isPrivateConversationType(type) || get(channelMessages)[channelId]?.some(isStoredRow) || !get(connected)) return true;
	try {
		await ensureChannelMembership(channelId);
		return true;
	} catch (error) {
		console.warn('[rooms] Could not enter a room to write in it:', error);
		return false;
	}
}

/** A room set to Live: nothing said there is saved, but the server would keep a file. The message field refuses it too. */
export const keepsNoFiles = (channelId: string): boolean => isLiveRoom(get(channels).find((channel) => channel.id === channelId));
