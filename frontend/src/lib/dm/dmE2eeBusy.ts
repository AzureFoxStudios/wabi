import { get, writable } from 'svelte/store';

const busy = writable<readonly string[]>([]);

/**
 * Conversations whose encryption is being changed right now. The middle and the side panel can show
 * the same conversation, and either can be closed and opened again before the answer is there. They
 * all read this one list, so the button stays "on its way" and nobody sends the same change twice.
 */
export const conversationsChanging = { subscribe: busy.subscribe };

/** Runs one change for a conversation, unless one is on its way already. Says whether it ran. */
export async function changeConversation(channelId: string | null | undefined, change: (channelId: string) => Promise<void>): Promise<boolean> {
	if (!channelId || get(busy).includes(channelId)) return false;
	busy.update((ids) => [...ids, channelId]);
	try {
		await change(channelId);
		return true;
	} finally {
		busy.update((ids) => ids.filter((id) => id !== channelId));
	}
}
