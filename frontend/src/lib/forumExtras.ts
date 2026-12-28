/** What a forum has beside its posts: labels, scores and awards (server: `forum_extras.rs`). */
import type { ForumLabel } from './forumLabels';

export interface ForumStanding {
	score: number;
	useful: number;
	solved: number;
	awards: number;
}

export interface ForumAward {
	id: string;
	threadId: string;
	postId: string;
	givenBy: number;
	why: string;
	atMicros: number;
	canRemove: boolean;
}

export interface ForumExtras {
	labels: ForumLabel[];
	canSetLabels: boolean;
	/** By account. Somebody who is not in it has nothing yet. */
	people: Record<string, ForumStanding>;
	awards: ForumAward[];
	/** Awards the reader earned and has not given. */
	toGive: number;
}

export const MAX_AWARD_WHY = 200;

const number = (value: unknown) => Number(value) || 0;
const rows = (value: unknown) => (Array.isArray(value) ? (value as Record<string, unknown>[]) : []);

export function readForumExtras(answer: Record<string, unknown>): ForumExtras {
	const people: Record<string, ForumStanding> = {};
	for (const [id, row] of Object.entries((answer.people ?? {}) as Record<string, Record<string, unknown>>)) {
		people[id] = { score: number(row.score), useful: number(row.useful), solved: number(row.solved), awards: number(row.awards) };
	}
	return {
		labels: rows(answer.labels).map((row) => ({ name: String(row.name ?? ''), about: String(row.about ?? '') })),
		canSetLabels: answer.canSetLabels === true,
		people,
		awards: rows(answer.awards).map((row) => ({
			id: String(row.id), threadId: String(row.threadId), postId: String(row.postId), givenBy: number(row.givenBy),
			why: String(row.why ?? ''), atMicros: number(row.atMicros), canRemove: row.canRemove === true
		})),
		toGive: number(answer.toGive)
	};
}

/** Whether the reader can give this post an award now. */
export function canGiveAward(extras: ForumExtras | null, viewer: number | undefined, post: { post_id: string; author_user_id: number }): boolean {
	return Boolean(extras && viewer && extras.toGive > 0 && post.author_user_id !== viewer
		&& !extras.awards.some((award) => award.postId === post.post_id && award.givenBy === viewer));
}
