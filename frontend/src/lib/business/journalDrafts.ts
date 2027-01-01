/**
 * What somebody writes in the Journal and hasn't saved yet. It waits here, per day and per Planner,
 * while they look at something else, and goes with Save, Cancel or the entry's deletion.
 * Only in memory: closing the page asks first.
 */
import { get, writable } from 'svelte/store';
import type { DiaryEntry } from './types';

export interface JournalWords {
	content: string;
	tags: string;
	isPrivate: boolean;
	images: string[];
	signatures: DiaryEntry['signatures'];
}
export interface JournalDraft extends JournalWords {
	scope: string;
	/** The day, at its first moment. */
	day: number;
	/** The day as it was when the writing began. */
	began: JournalWords;
}

const drafts = writable<JournalDraft[]>([]);
export const journalDrafts = { subscribe: drafts.subscribe };

export const sameWords = (a: JournalWords, b: JournalWords): boolean =>
	a.content === b.content && a.tags === b.tags && a.isPrivate === b.isPrivate
	&& a.images.length === b.images.length && a.images.every((image, at) => image === b.images[at])
	&& JSON.stringify(a.signatures ?? []) === JSON.stringify(b.signatures ?? []);

const isOf = (scope: string, day: number) => (draft: JournalDraft) => draft.scope === scope && draft.day === day;

export const hasDrafts = (scope?: string): boolean => get(drafts).some((draft) => draft.scope === scope);
export const draftOf = (scope: string, day: number): JournalDraft | undefined => get(drafts).find(isOf(scope, day));

export function keepDraft(draft: JournalDraft): void {
	drafts.update((all) => [...all.filter((one) => !isOf(draft.scope, draft.day)(one)), draft]);
}

export function dropDraft(scope: string, day: number): void {
	if (draftOf(scope, day)) drafts.update((all) => all.filter((one) => !isOf(scope, day)(one)));
}

/** The words of a saved entry, or of a day without one. */
export const wordsFrom = (entry?: DiaryEntry | null): JournalWords => ({
	content: entry?.content ?? '', tags: entry?.tags?.join(', ') ?? '', isPrivate: entry?.isPrivate ?? false, images: entry?.images ?? [], signatures: entry?.signatures ?? []
});

/**
 * The words to go on with. The entry may have been changed elsewhere meanwhile, such as in another tab:
 * what only one of the two changed counts as it is there, and where both did, both stay.
 */
export function wordsOf(draft: JournalDraft, entry?: DiaryEntry | null): JournalWords {
	const { content, tags, isPrivate, images, signatures, began } = draft, mine = { content, tags, isPrivate, images, signatures };
	if (!entry) return mine;
	const now = wordsFrom(entry);
	function pick<K extends keyof JournalWords>(field: K, both: () => JournalWords[K]): JournalWords[K] {
		const same = (a: JournalWords, b: JournalWords) => JSON.stringify(a[field]) === JSON.stringify(b[field]);
		return same(mine, began) ? now[field] : same(now, began) || same(now, mine) ? mine[field] : both();
	}
	const list = (text: string) => text.split(',').map((tag) => tag.trim()).filter(Boolean);
	return {
		content: pick('content', () => [now.content, content].filter((part) => part.trim()).join('\n\n')),
		tags: pick('tags', () => [...new Set([...list(now.tags), ...list(tags)])].join(', ')),
		isPrivate: pick('isPrivate', () => isPrivate),
		images: pick('images', () => [...new Set([...now.images, ...images])]),
		signatures: pick('signatures', () => [...(now.signatures ?? []), ...(signatures ?? []).filter((one) => !now.signatures?.some((other) => other.name === one.name))])
	};
}
