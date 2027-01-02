/**
 * Private chats that somebody deleted without a connection. They wait in the queue (wabidb/drain.ts), and each goes out
 * once: a second time would also take away what was written there since. When the line goes before the server has
 * answered, the next list of rooms says what became of it.
 */
import { get } from 'svelte/store';
import { channels } from '$lib/channelStore';
import { refusalReason } from '$lib/limitRefusal';
import { getWabiDB } from '$lib/wabidb';
import type { QueuedAction } from '$lib/wabidb/types';

/** What each connection was asked to delete, and how the queue calls it. Null once the server has answered. */
const asked = new WeakMap<object, Map<string, string | null>>();

/** The chat is still there, and whoever deleted it hears why. Set by the app shell, which knows names. */
let stays: (channelId: string, reason: string) => void = () => {};
export function whenChatStays(say: typeof stays): void { stays = say; }

/** The list of rooms has come over this line. `current`: it still stands, for the same person. */
export async function _deleteChat(
	sock: { emit(event: string, payload: unknown): unknown }, { id, payload, attemptedAt }: QueuedAction, current: () => boolean
): Promise<void> {
	const { channelId } = payload as { channelId: string };
	const db = getWabiDB();
	if (!db || asked.get(sock)?.has(channelId)) return;
	const isThere = get(channels).some((channel) => channel.id === channelId);
	// Deleted on another device meanwhile, or it has left over an earlier line.
	if (!isThere || attemptedAt !== undefined) {
		await db.markSynced(id);
		if (isThere) stays(channelId, refusalReason({ code: 'no_answer' }) ?? '');
		return;
	}
	if (!await db.claimMessage(id)) return;
	if (!current()) return db.releaseMessage(id);
	asked.set(sock, (asked.get(sock) ?? new Map<string, string | null>()).set(channelId, id));
	sock.emit('delete-dm', { channelId });
}

/** The server has answered. `why`: it did not delete the chat. */
export function _chatAnswered(sock: object, channelId: string, why?: string): void {
	const id = asked.get(sock)?.get(channelId);
	if (!id) return;
	asked.get(sock)!.set(channelId, null);
	void getWabiDB()?.markSynced(id).catch((error) => console.warn('[queue] Could not record what became of a deleted chat', error));
	if (why !== undefined) stays(channelId, why);
}
