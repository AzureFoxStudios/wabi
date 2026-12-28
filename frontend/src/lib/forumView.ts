/**
 * Presentation helpers for the forum surface (design contract §8.7). Pure functions, so the list
 * order, the vote labels, the byline's version note and the error copy are testable without
 * mounting ForumChannel.
 */
import type { ForumPost } from './forumStore';

export type ForumSort = 'active' | 'newest' | 'top' | 'oldest';

/** The sort select's options, in menu order; the words are `forum.sort_<value>`. The first is the default. */
export const FORUM_SORTS: readonly ForumSort[] = ['active', 'newest', 'top', 'oldest'];

/** "Latest activity" needs reply counts in the list. An older server has none, so it is not offered there. */
export function forumSorts(threads: readonly Pick<ForumPost, 'reply_count'>[]): readonly ForumSort[] {
	return !threads.length || threads.some((thread) => thread.reply_count !== undefined) ? FORUM_SORTS : FORUM_SORTS.slice(1);
}

/** When something last happened in a thread: its newest reply, else the thread itself. In microseconds. */
export function forumActivity(thread: Pick<ForumPost, 'created_at_micros' | 'last_reply_at_micros'>): number {
	return Math.max(thread.created_at_micros, thread.last_reply_at_micros ?? 0);
}

/**
 * Somebody else answered after this reader last had the thread open on this device. A thread never
 * opened here is not "new replies"; the reader's own thread counts as read when it was written.
 */
export function forumHasNewReplies(
	thread: Pick<ForumPost, 'author_user_id' | 'created_at_micros' | 'last_reply_at_micros' | 'last_reply_user_id'>,
	readUpTo: number | undefined,
	me: number | undefined
): boolean {
	if (thread.last_reply_at_micros === undefined || (me !== undefined && thread.last_reply_user_id === me)) return false;
	const seen = readUpTo ?? (me !== undefined && thread.author_user_id === me ? thread.created_at_micros : undefined);
	return seen !== undefined && thread.last_reply_at_micros > seen;
}

/** Words of a post as a Markdown quote that says whose they are, for the start of a reply. */
export function forumQuote(name: string, words: string): string {
	const lines = words.trim().split('\n').map((line) => line.trimEnd());
	const who = name.replace(/[\\`*_[\]<>~|]/g, '\\$&');
	return [`**${who}:** ${lines[0]}`, ...lines.slice(1)].map((line) => `> ${line}`.trimEnd()).join('\n');
}

/** Microseconds (or milliseconds from older records) to epoch milliseconds. */
export function forumMillis(micros: number): number {
	return micros > 1e12 ? Math.floor(micros / 1000) : micros;
}

/** The score a post shows: up votes minus down votes. */
export function forumScore(post: Pick<ForumPost, 'votes_up' | 'votes_down'>): number {
	return (Number(post.votes_up) || 0) - (Number(post.votes_down) || 0);
}

export function forumPoints(score: number): string {
	return `${score} ${Math.abs(score) === 1 ? 'point' : 'points'}`;
}

/** "Upvote, 7 points": the vote button's accessible name carries the current score. */
export function forumVoteLabel(direction: 'up' | 'down', score: number): string {
	return `${direction === 'up' ? 'Upvote' : 'Downvote'}, ${forumPoints(score)}`;
}

/**
 * A sorted copy of the thread list. The server returns threads in storage-key order, which means
 * nothing to a reader, so the list always says how it is ordered. Ties keep the newer thread first
 * and then the incoming order, so the list never reshuffles between identical loads.
 */
export function sortForumThreads(threads: readonly ForumPost[], sort: ForumSort): ForumPost[] {
	const indexed = threads.map((thread, index) => ({ thread, index }));
	const created = (post: ForumPost) => forumMillis(post.created_at_micros);
	indexed.sort((a, b) => {
		let order = 0;
		if (sort === 'active') order = forumMillis(forumActivity(b.thread)) - forumMillis(forumActivity(a.thread));
		if (sort === 'top') order = forumScore(b.thread) - forumScore(a.thread);
		if (sort === 'oldest') order = created(a.thread) - created(b.thread);
		if (order === 0 && sort !== 'oldest') order = created(b.thread) - created(a.thread);
		return order || a.index - b.index;
	});
	return indexed.map((entry) => entry.thread);
}

/** The byline's version note: "Original version" until the post is edited, then "Edited 3h ago". */
export function forumVersionNote(post: Pick<ForumPost, 'edited_at_micros'>, formatTime: (micros: number) => string): string {
	return post.edited_at_micros ? `Edited ${formatTime(post.edited_at_micros)}` : 'Original version';
}

/** The actions whose failure the forum says in its own words, beside the action (§7.16). */
export type ForumAction = 'vote' | 'solution' | 'delete-reply' | 'remove-thread' | 'load-threads' | 'load-thread';

/**
 * A failure in plain words: the cause in one line and what is known about the result. The raw
 * message ("Failed to vote: Bad Request") is for the console, never the page. The copy never
 * claims nothing changed where the request may have reached the server: a dropped connection
 * can still have deleted a reply.
 */
export function forumActionCopy(action: ForumAction): { title: string; text: string } {
	switch (action) {
		case 'vote':
			return { title: 'Your vote was not confirmed', text: 'The score shown is the last one the server sent. Reload the thread before you vote again.' };
		case 'solution':
			return { title: 'Could not mark the solution', text: 'The server did not confirm it. Reload the thread to check before you try again.' };
		case 'delete-reply':
			return { title: 'Could not delete the reply', text: 'It may still be in the thread. Reload the thread to check before you try again.' };
		case 'remove-thread':
			return { title: 'Could not remove the thread', text: 'It may still be in the list. Reload the forum to check before you try again.' };
		case 'load-thread':
			return { title: 'Could not load this thread', text: 'Its replies may be missing here. Try again in a moment.' };
		case 'load-threads':
			return { title: 'Could not load threads', text: 'Check your connection, then try again.' };
	}
}

/**
 * A category rename moves one thread at a time, so a failure can land part-way. The copy says
 * how many threads already carry the new name, read back from the list after the attempt.
 */
export function forumRenameCopy(from: string, to: string, moved: number, total: number): { title: string; text: string } {
	if (moved <= 0) return { title: `Could not rename ${from}`, text: `Every thread is still in ${from}. Try again in a moment.` };
	const rest = total - moved;
	return {
		title: `Could not move every thread to ${to}`,
		text: `${moved} of ${total} ${total === 1 ? 'thread' : 'threads'} moved; ${rest === 1 ? 'one is' : `${rest} are`} still in ${from}. Rename ${from} again to move the rest.`
	};
}

/**
 * Who is offered "Mark as solution" on a reply: the thread's author or a moderator (`canPick`),
 * and never on a reply they wrote themselves (forum-wiki#8). A moderator may still mark the
 * thread author's own answer.
 */
export function forumCanMarkSolution(canPick: boolean, viewerId: number | undefined, replyAuthorId: number): boolean {
	return canPick && viewerId !== undefined && viewerId !== replyAuthorId;
}

/**
 * A vote button's state. An account has one vote on a post: the button it was given with stays
 * pressed and does nothing more, the other one switches it. The server cannot take a vote back.
 * While the request runs both wait. An older server adds every vote, so there one vote locks both
 * buttons (`final`, ForumPost.vote_final).
 */
export function forumVoteState(direction: 'up' | 'down', myVote: 'up' | 'down' | undefined, voting: boolean, final = false): { pressed: boolean; locked: boolean } {
	return { pressed: myVote === direction, locked: voting || myVote === direction || (final && myVote !== undefined) };
}

/**
 * What a reader has to know about where a score comes from, or '' when it is people's votes only.
 * Votes without a known voter are left on servers whose history is no longer whole.
 */
export function forumVoteSourceNote(
	post: Pick<ForumPost, 'ai_votes' | 'ai_votes_left_out' | 'unattributed_votes'>,
	t: (key: string, options?: { values: { count: number } }) => string
): string {
	const notes: string[] = [];
	if (post.ai_votes_left_out) notes.push(t('forum.ai_votes_left_out'));
	else if (post.ai_votes > 0) notes.push(t('forum.ai_votes', { values: { count: post.ai_votes } }));
	if (post.unattributed_votes > 0) notes.push(t('forum.votes_unattributed', { values: { count: post.unattributed_votes } }));
	return notes.join(' ');
}

/**
 * Show a category on list rows only when it tells the rows apart: the list is not filtered to
 * one category and the threads span more than one (a "Discussion" pill on every row says nothing).
 */
export function forumRowsShowCategory(categories: readonly string[], filtered: boolean): boolean {
	return !filtered && new Set(categories).size > 1;
}

/**
 * The category filter's rows, in the order categories are known: the ones threads use, the ones
 * added on this device (so a new one can be found before a thread uses it) and the applied one.
 * Unused defaults are left out; a filter that can only answer "No threads match" is noise.
 */
export function forumFilterCategories(
	categories: readonly string[],
	counts: ReadonlyMap<string, number>,
	custom: readonly string[],
	active: string | null
): string[] {
	return categories.filter((cat) => (counts.get(cat) || 0) > 0 || custom.includes(cat) || cat === active);
}
