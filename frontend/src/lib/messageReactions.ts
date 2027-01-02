/**
 * messageReactions.ts
 * Reaction management for messages
 *
 * Extracted from messageStore.ts for single responsibility.
 * Manages:
 * - Adding/removing emoji reactions to messages
 */

import { get } from 'svelte/store';
import { getSocket, connected } from './socketConnection';
import { getWabiDB } from '$lib/wabidb';

/** `until`: a vote that waits for the line longer than its poll goes on does not go out any more (wabidb/drain.ts). */
export async function addReaction(channelId: string, messageId: string, emojiId: string, until?: string | null): Promise<void> {
	const db = getWabiDB();
	// Before asking for a socket: between two attempts to connect there is none.
	if (db && !get(connected)) {
		await db.enqueue({ scopeId: 'corechat', type: 'add-reaction', payload: { channelId, messageId, emojiId, ...(until && { until }) } });
		return;
	}
	getSocket()?.emit('add-emoji-reaction', { channelId, messageId, emojiId });
}

export async function removeReaction(channelId: string, messageId: string, emojiId: string, until?: string | null): Promise<void> {
	const db = getWabiDB();
	// Before asking for a socket: between two attempts to connect there is none.
	if (db && !get(connected)) {
		await db.enqueue({ scopeId: 'corechat', type: 'remove-reaction', payload: { channelId, messageId, emojiId, ...(until && { until }) } });
		return;
	}
	getSocket()?.emit('remove-emoji-reaction', { channelId, messageId, emojiId });
}

const refused = new Set<(messageId: string) => void>();
/** Hear when the server does not take a reaction on a message. The person has been told why. */
export function onReactionRefused(listener: (messageId: string) => void): () => void {
	refused.add(listener);
	return () => { refused.delete(listener); };
}
export function _reactionRefused(messageId: string | undefined): void {
	if (messageId) for (const listener of [...refused]) listener(messageId);
}
