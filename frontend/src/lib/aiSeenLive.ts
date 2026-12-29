/** aiSeen.ts wired to the app: the rooms, who is signed in, and which AIs a room has. */
import { get } from 'svelte/store';
import { channels } from './channelStore';
import { currentUser, serverMembers } from './presenceIdentity';
import { isPrivateConversationType } from './privacy/privacyState';
import { authorAccountId } from './authorAccountId';
import { callsAi, createAiSeen, PATIENCE_MS, placeOf, type CalledAi } from './aiSeen';

const live = createAiSeen({ now: () => Date.now(), later: (run, ms) => setTimeout(run, ms), cancel: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>) });
export const aiNotes = live.notes;
export const _aiSeen = live.seen;
export const _clearAiSeen = live.clear;

/** The AIs of the rooms. Loaded at the first call: this file is part of the first visit, that one is not. */
let rooms: typeof import('./roomAiPlace') | null = null;
async function askWhoIsIn(channelId: string): Promise<void> {
	rooms ??= await import('./roomAiPlace');
	if (get(rooms.roomAiListOf)(channelId)?.state !== 'ready') await rooms.refreshRoomAis(channelId);
}

/** The AIs a text in this room is for: those it calls, or the one a private chat is with. */
function calledIn(channelId: string, text: string): CalledAi[] {
	const channel = get(channels).find((candidate) => candidate.id === channelId);
	if (isPrivateConversationType(channel?.type)) {
		const other = authorAccountId(channel?.otherUser?.id) ?? channel?.otherUser?.dbUserId;
		const ai = get(serverMembers).find((member) => member.isBot === true && member.dbUserId === other);
		return ai?.dbUserId ? [{ id: ai.dbUserId, name: ai.username }] : [];
	}
	// A renamed AI still answers to its first name.
	const firstName = (id: number) => get(serverMembers).find((member) => member.dbUserId === id)?.handle ?? '';
	return ((rooms && get(rooms.roomAiListOf)(channelId)?.accounts) ?? []).filter((account) => account.kind !== 'unknown' && (callsAi(text, account.name) || callsAi(text, firstName(account.id))));
}

function expect(channelId: string, threadId: string | null, messageId: string, text: string): void {
	const inPrivate = isPrivateConversationType(get(channels).find((channel) => channel.id === channelId)?.type);
	if (!inPrivate) {
		if (!text.includes('@')) return;
		// Without the list nobody is waited for.
		void askWhoIsIn(channelId).catch(() => undefined);
	}
	live.waitFor(placeOf(channelId, threadId), messageId, threadId ? PATIENCE_MS.thread : PATIENCE_MS.chat, () => calledIn(channelId, text));
}

/** Every message that arrives in a chat. `own`: written by the account of the viewer. */
export function _aiSeenMessage(channelId: string, message: { id: string; userId?: string; text?: string; timestamp?: number }, own: boolean): void {
	// One that comes a second time, such as after a lost connection, waits for nobody.
	if (own && Date.now() - (message.timestamp ?? 0) > PATIENCE_MS.chat) return;
	if (own) expect(channelId, null, message.id, message.text ?? '');
	else {
		const author = authorAccountId(message.userId);
		if (author !== null) live.wrote(placeOf(channelId), author);
	}
}

/** The viewer wrote this post. */
export function expectInThread(channelId: string, threadId: string, post: { post_id: string; body: string }): void {
	if (get(currentUser)?.dbUserId) expect(channelId, threadId, post.post_id, post.body);
}
