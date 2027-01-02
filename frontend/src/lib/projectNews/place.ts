/** Where cards, posts, pages and pictures stand between the messages of a project's Discussion, and meetings in any room. */
import { localDayKey } from '../components/message/streamMarks';
import { cardTime, placeInTime, type ProjectCard } from '../projectCards';
import type { Planned } from '../meetings/question';
import { pageKey, postKey, type NewsLists, type NewsPage, type NewsPicture, type NewsPost } from './news';

/** One row of its own between two messages. `at` is when it happened, in milliseconds. */
export type StreamEntry = { key: string; at: number } & (
	| { kind: 'cards'; cards: ProjectCard[] }
	| { kind: 'post'; post: NewsPost }
	| { kind: 'page'; page: NewsPage }
	| { kind: 'pictures'; pictures: NewsPicture[] }
	| { kind: 'meeting'; meeting: Planned }
);
/** What stands before a message: `above` its day's rule, or `under` it. */
export interface Slot { above: StreamEntry[]; under: StreamEntry[] }

/** Pictures this close together are one row, also when people write in between. */
export const RUN_MS = 10_000;
/** Messages that may be written meanwhile; then the row is too far up, and another one begins. */
export const RUN_MESSAGES = 3;

/**
 * What was done last to a post or a page, and when. It stands where that happened. Votes and a
 * solution carry no time, so they change it where it is.
 */
export function lastDone(thing: NewsPost | NewsPage): { what: 'new' | 'reply' | 'edit'; micros: number } {
	const reply = 'lastReplyAtMicros' in thing ? thing.lastReplyAtMicros ?? 0 : 0;
	const edit = thing.editedAtMicros ?? 0;
	if (reply > 0 && reply >= edit) return { what: 'reply', micros: reply };
	return edit > thing.createdAtMicros ? { what: 'edit', micros: edit } : { what: 'new', micros: thing.createdAtMicros };
}

type One = { at: number } & ({ card: ProjectCard } | { post: NewsPost } | { page: NewsPage } | { picture: NewsPicture } | { meeting: Planned });

/**
 * `slots[i]` stands before message `i`; the extra last one is the end. Cards next to each other lie
 * in one row, and so do pictures; a new day begins a new row.
 */
export function placeEntries(cards: readonly ProjectCard[], news: NewsLists, times: readonly number[], older = false, newer = false, meetings: readonly Planned[] = []): StreamEntry[][] {
	const all: One[] = [
		...cards.map((card) => ({ at: cardTime(card), card })),
		...news.posts.map((post) => ({ at: lastDone(post).micros / 1000, post })),
		...news.pages.map((page) => ({ at: lastDone(page).micros / 1000, page })),
		// Several can carry the very same time; the server's order is the newest first.
		...news.pictures.toReversed().map((picture) => ({ at: picture.createdAtMicros / 1000, picture })),
		...meetings.map((meeting) => ({ at: meeting.createdAtMicros / 1000, meeting }))
	].sort((a, b) => a.at - b.at);

	let run: { slot: number; entry: Extract<StreamEntry, { kind: 'pictures' }> } | null = null;
	return placeInTime(all, (one) => one.at, times, older, newer).map((slot, index) => {
		const entries: StreamEntry[] = [];
		const sameDay = (entry: StreamEntry, at: number) => localDayKey(entry.at) === localDayKey(at);
		for (const one of slot) {
			const { at } = one;
			const last = entries.at(-1);
			if ('post' in one) entries.push({ key: postKey(one.post), at, kind: 'post', post: one.post });
			else if ('page' in one) entries.push({ key: pageKey(one.page), at, kind: 'page', page: one.page });
			else if ('meeting' in one) entries.push({ key: `meeting:${one.meeting.meetingId}`, at, kind: 'meeting', meeting: one.meeting });
			else if ('card' in one) {
				if (last?.kind === 'cards' && sameDay(last, at)) { last.cards.push(one.card); last.at = at; }
				else entries.push({ key: `cards:${one.card.taskId}`, at, kind: 'cards', cards: [one.card] });
			} else {
				const goesOn = run && at - run.entry.at <= RUN_MS && index - run.slot <= RUN_MESSAGES ? run.entry : last?.kind === 'pictures' ? last : null;
				if (goesOn && sameDay(goesOn, at)) { goesOn.pictures.push(one.picture); goesOn.at = at; }
				else {
					const entry = { key: `pictures:${one.picture.id}`, at, kind: 'pictures' as const, pictures: [one.picture] };
					entries.push(entry);
					run = { slot: index, entry };
				}
			}
		}
		return entries;
	});
}

/** Entries of the day a message opens stand under that day's rule, the ones before it above. */
export function splitAtDay(entries: StreamEntry[], day: string | undefined): Slot {
	if (!day) return { above: entries, under: [] };
	const at = entries.findIndex((entry) => localDayKey(entry.at) === day);
	return at < 0 ? { above: entries, under: [] } : { above: entries.slice(0, at), under: entries.slice(at) };
}
