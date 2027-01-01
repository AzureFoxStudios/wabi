import { ComposerDraftMemory } from './composerDrafts';
import { composerDraftRealm } from './composerDraftState';
import { onAuthSessionCleared } from './authSession';
import { askBeforeLeaving } from './askBeforeLeaving';
import { DraftShelf } from './draftShelf';
import { forumBody } from './forumBody';
import { groupMembership } from './groupAccess';
import { getServerUrl } from './serverUrl';
import type { ForumAttachment } from './forumStore';

export type ForumDraft = {
	body: string;
	title: string;
	category: string;
	files: File[];
	uploaded: [File, ForumAttachment][];
	/** What went out last, while nobody knows whether it arrived. */
	tried?: ForumTry | null;
};
/**
 * `text` is what was typed, `body` what was sent: with the pictures. `after` is the newest post the page knew then.
 * `lost`: the page was left with those pictures still chosen. After that they are only in `body`.
 */
export interface ForumTry { title: string; text: string; category: string; body: string; after: number; lost?: boolean }
/** This is what went out: the same words, labels and pictures. */
export function sentAsIs({ tried, title, body, category, files, uploaded }: ForumDraft): boolean {
	if (!tried || tried.title !== title.trim() || tried.category !== category || tried.text !== body.trim()) return false;
	if (!files.length && tried.lost) return true;
	const sent = files.flatMap((file) => uploaded.find(([one]) => one === file)?.[1] ?? []);
	return sent.length === files.length && tried.body === forumBody(body.trim(), sent);
}
/** Owned by center/panel and thread. The words survive a reload; the browser asks before it drops chosen pictures. */
export const forumDrafts = new ComposerDraftMemory<ForumDraft>(composerDraftRealm, new DraftShelf<ForumDraft>('forum',
	(draft) => {
		const { title, body, category, files, tried } = draft;
		// A device keeps no pictures, so it keeps whether these were the ones that went out.
		return title.trim() || body.trim() ? { title, body, category, tried: tried && files.length ? { ...tried, lost: sentAsIs(draft) } : tried } : null;
	},
	(words: Pick<ForumDraft, 'title' | 'body' | 'category' | 'tried'>) => ({
		tried: typeof words.tried?.body === 'string' ? words.tried : null,
		title: String(words.title ?? ''), body: String(words.body ?? ''), category: String(words.category ?? ''), files: [], uploaded: [] }),
	(draft) => draft.files.length === 0));
askBeforeLeaving(() => forumDrafts.wouldBeLost());
// Signing out of another server, in another window, leaves these alone.
onAuthSessionCleared((server) => { if (server === getServerUrl()) forumDrafts.clear(); });
groupMembership.onContextChanged(() => forumDrafts.clear());
groupMembership.onRevoked(({ channelId }) => forumDrafts.remove(channelId));
