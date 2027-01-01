/**
 * The review queue of a project: work that waits for a look, what whoever brought it says they
 * checked, and what each person or AI said. The server decides who may approve; this holds the
 * shapes, the requests, and how a typed place becomes something to look at.
 */
import { idOf, sameWords, sendChange, sendNew } from './projectRefusal';
import { ask, myId, sourceLink } from './projectWorkflow';

export type ReviewState = 'open' | 'approved' | 'changes_requested' | 'withdrawn';
export const REVIEW_KINDS = ['change', 'artwork', 'build', 'document', 'other'] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];
export type ItemRole = 'before' | 'after' | 'reference';
export interface LorePlace { path: string; revision: string; startLine: number | null; endLine: number | null }
export interface ReviewItem { label: string; role: ItemRole; link: string; lore: LorePlace | null }
export interface ReviewCheck { name: string; result: 'passed' | 'failed' | 'not_run'; note: string }
export type VerdictKind = 'approve' | 'request_changes' | 'comment';
export interface Verdict { userId: number; byAi: boolean; verdict: VerdictKind; note: string; round: number; atMicros: number }
export interface Review {
	reviewId: string; title: string; kind: ReviewKind; state: ReviewState; summary: string;
	items: ReviewItem[]; checks: ReviewCheck[]; taskId: string | null;
	askedByUserId: number; askedByAi: boolean; round: number; verdicts: Verdict[];
	createdAtMicros: number; updatedAtMicros: number; revision: number;
	/** What the work was taken over with, such as "commit 1a2b3c4". The state is `withdrawn` then. */
	wentInWith?: string;
}
export interface ReviewWork { title: string; kind: ReviewKind; summary: string; items: ReviewItem[]; checks: ReviewCheck[]; taskId?: string }

const at = (row: Review) => `reviews/${encodeURIComponent(row.reviewId)}`;
export const fetchReviews = async (channelId: string) => (await ask<{ reviews: Review[] }>(channelId, 'reviews')).reviews;
export const reviewNow = async (channelId: string, id: string) => (await fetchReviews(channelId)).find((one) => one.reviewId === id);
export const reviewHolds = (row: Review, work: ReviewWork) => sameWords([row.title, row.kind, row.summary, row.items, row.checks], [work.title, work.kind, work.summary, work.items, work.checks]);

export const askReview = (channelId: string, operationId: string, work: ReviewWork, correct = true): Promise<Review> => sendNew(
	correct,
	() => ask<Review>(channelId, 'reviews', { operationId, ...work }),
	() => reviewNow(channelId, idOf('review', operationId)),
	(there) => reviewHolds(there, work),
	// Nobody has said anything about it yet: it takes the newer words.
	async (there) => (there.revision === 1 ? renewReview(channelId, there, work) : null)
);
export const roundArrived = (now: Review, was: { revision: number; round: number }, work: ReviewWork): boolean =>
	now.revision > was.revision && now.round === was.round + 1 && reviewHolds(now, work);
export const verdictArrived = (now: Review, before: number, verdict: VerdictKind, note: string): boolean =>
	now.verdicts.slice(before).some((one) => one.userId === myId() && one.verdict === verdict && sameWords(one.note, note));
export const renewReview = (channelId: string, row: Review, work: ReviewWork): Promise<Review> => sendChange(
	() => ask<Review>(channelId, at(row), { expectedRevision: row.revision, ...work }, 'PUT'),
	() => reviewNow(channelId, row.reviewId),
	(now) => roundArrived(now, row, work)
);
export const judgeReview = (channelId: string, row: Review, verdict: VerdictKind, note: string): Promise<Review> => sendChange(
	() => ask<Review>(channelId, `${at(row)}/verdicts`, { expectedRevision: row.revision, verdict, note }),
	() => reviewNow(channelId, row.reviewId),
	(now) => verdictArrived(now, row.verdicts.length, verdict, note)
);
export const withdrawReview = (channelId: string, row: Review): Promise<Review> => sendChange(
	() => ask<Review>(channelId, `${at(row)}/withdraw`, { expectedRevision: row.revision }),
	() => reviewNow(channelId, row.reviewId),
	(now) => now.state === 'withdrawn'
);

/** What the server takes: things to look at, checks, and characters in the name of one. */
export const MOST_ITEMS = 20, MOST_CHECKS = 50, CHECK_LENGTH = 200;
/** A check as one line of the form. */
export const checkLine = (check: ReviewCheck): string => (check.name + (check.note ? ` (${check.note})` : '')).replace(/\s*\n\s*/g, ' ').trim();
/** One check on each line, without the empty ones. A line nobody changed stays the check it was (`known`), with its note apart. */
export const checksFrom = (text: string, result: ReviewCheck['result'], known: ReviewCheck[] = []): ReviewCheck[] =>
	text.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
		const before = known.find((check) => checkLine(check) === line);
		return before ? { name: before.name, result, note: before.note } : { name: line, result, note: '' };
	});
export const checksText = (checks: ReviewCheck[], result: ReviewCheck['result']): string =>
	checks.filter((check) => check.result === result).map(checkLine).join('\n');

/**
 * What somebody typed as a place to look at: a web address, or a file of this project's Lore as
 * `path/to/file`, with `@revision` and `:12-30` behind it if they know them. `null` for anything else.
 */
export function placeFrom(typed: string): ReviewItem | null {
	const text = typed.trim();
	const link = sourceLink(text);
	if (link) return { label: new URL(link).hostname, role: 'reference', link, lore: null };
	const file = /^([^\s@:\\]+(?: [^\s@:\\]+)*?)(?:@([\w.-]+))?(?::(\d+)(?:-(\d+))?)?$/.exec(text);
	if (!file || !/[/.]/.test(file[1]) || file[1].split('/').some((part) => !part || part === '.' || part === '..')) return null;
	const [startLine, endLine] = [file[3], file[4]].map((line) => (line ? Number(line) : null));
	if (startLine === 0 || (startLine && endLine && endLine < startLine)) return null;
	return { label: file[1], role: 'reference', link: '', lore: { path: file[1], revision: file[2] ?? '', startLine, endLine } };
}

/** A picture kept on this server. One from elsewhere stays a link, so looking at a review calls no other site. */
export const isPicture = (item: ReviewItem): boolean => /^\/uploads\/[^?#]+\.(png|jpe?g|gif|webp|avif)$/i.test(item.link);

/** The first picture from before and the first from after, when there are both. */
export function picturePair(items: ReviewItem[]): { before: ReviewItem; after: ReviewItem } | null {
	const [before, after] = (['before', 'after'] as const).map((role) => items.find((item) => item.role === role && isPicture(item)));
	return before && after ? { before, after } : null;
}
