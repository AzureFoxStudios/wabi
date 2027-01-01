/** The comments of a shared file, counted the way the server counts them (workspace.rs). */
import type { Review } from './bridge';
import { bytes } from './textLimits';

/** So many can be open at once. A server from before keeps no more than this altogether. */
const MOST_OPEN = 200;
/** So many are kept with one file, resolved ones included, and so many bytes of text: 200 of the longest, each with its place. */
const MOST_KEPT = 500, MOST_TEXT = 200 * (32768 + 4096);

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
/** Why the server takes no more comments for this file: too many are open, or too many are kept. */
export function fullOf(reviews: Review[], counts: 'open' | 'all'): 'open' | 'kept' | null {
	if (counts === 'all') return reviews.length >= MOST_OPEN ? 'kept' : null;
	// The longest one somebody can send fits as long as this says nothing: 8,192 letters, and its place.
	const room = MOST_TEXT - 32768 - 4096, all = (size: (text: string) => number) => reviews.reduce((sum, item) => sum + size(item.body) + size(item.anchor ?? ''), 0);
	// A letter takes three bytes at most, so the bytes are counted only when it gets close.
	if (reviews.length >= MOST_KEPT || (all((text) => text.length) * 3 > room && all(bytes) > room)) return 'kept';
	return stillOpen(reviews) >= MOST_OPEN ? 'open' : null;
}
