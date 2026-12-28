/** How far this person has read each thread, kept on this device. */
import { writable } from 'svelte/store';
import { getServerUrl } from './serverUrl';

const MOST_THREADS = 500;
const key = (account: number | string) => `wabi:forum-read:v1:${encodeURIComponent(getServerUrl())}:${account}`;

function load(account: number | string): Record<string, number> {
	try {
		const kept = JSON.parse(localStorage.getItem(key(account)) || '{}');
		return kept && typeof kept === 'object' && !Array.isArray(kept) ? kept : {};
	} catch { return {}; }
}

/** Goes up each time a place is kept, so that a list of threads can follow. */
export const forumReadChanges = writable(0);

/** Every thread opened here, with when the newest post seen in it was written. */
export function forumReadMarks(account: number | string): ReadonlyMap<string, number> {
	return new Map(Object.entries(load(account)).filter(([, at]) => typeof at === 'number'));
}

/** When the newest post seen was written; undefined for a thread never opened here. */
export function forumReadUpTo(account: number | string, threadId: string): number | undefined {
	const at = load(account)[threadId];
	return typeof at === 'number' ? at : undefined;
}

export function markForumRead(account: number | string, threadId: string, atMicros: number): void {
	const { [threadId]: before = 0, ...others } = load(account);
	if (atMicros <= before) return;
	// The thread read last stands last, so the oldest are the ones let go.
	const kept = [...Object.entries(others), [threadId, atMicros] as const].slice(-MOST_THREADS);
	try { localStorage.setItem(key(account), JSON.stringify(Object.fromEntries(kept))); } catch { /* the place is not kept then */ }
	forumReadChanges.update((n) => n + 1);
}

type Post = { post_id: string; author_user_id: number; created_at_micros: number };
/** Where a thread opens: its first unread reply, else its last one. Null is the top, as on a first visit. */
export function forumLanding(replies: readonly Post[], readUpTo: number | undefined, me: number | undefined): { postId: string; isNew: boolean } | null {
	if (readUpTo === undefined || !replies.length) return null;
	const fresh = replies.find((reply) => reply.created_at_micros > readUpTo && reply.author_user_id !== me);
	return fresh ? { postId: fresh.post_id, isNew: true } : { postId: replies[replies.length - 1].post_id, isNew: false };
}
