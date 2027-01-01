/** The comments of a shared file, counted the way the server counts them (workspace.rs). */
import type { Review } from './bridge';

/** So many can be open at once. */
export const MOST_OPEN = 200;
/** So many are kept with one file, resolved ones included. */
export const MOST_KEPT = 500;

/** The comments still to be dealt with. Once one is, so are the answers to it. */
export function stillOpen(reviews: Review[]): number {
	const open = new Set<string>();
	// An answer always stands behind what it answers.
	for (const item of reviews) if (item.state === 'open' && (!item.parentId || open.has(item.parentId))) open.add(item.id);
	return open.size;
}
/** Everything under one comment: its answers, and the answers to those. */
export function answersTo(reviews: Review[], id: string): Review[] {
	const under = new Set([id]);
	return reviews.filter((item) => item.parentId && under.has(item.parentId) && under.add(item.id));
}
