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
	/** The entry as it was when the writing began; null for a new one. */
	began: number | null;
}

const drafts = writable<JournalDraft[]>([]);
export const journalDrafts = { subscribe: drafts.subscribe };

export const sameWords = (a: JournalWords, b: JournalWords): boolean =>
	a.content === b.content && a.tags === b.tags && a.isPrivate === b.isPrivate
	&& a.images.length === b.images.length && a.images.every((image, at) => image === b.images[at])
	&& JSON.stringify(a.signatures ?? []) === JSON.stringify(b.signatures ?? []);

const isOf = (scope: string, day: number) => (draft: JournalDraft) => draft.scope === scope && draft.day === day;

export const draftOf = (scope: string, day: number): JournalDraft | undefined => get(drafts).find(isOf(scope, day));

export function keepDraft(draft: JournalDraft): void {
	drafts.update((all) => [...all.filter((one) => !isOf(draft.scope, draft.day)(one)), draft]);
}

export function dropDraft(scope: string, day: number): void {
	if (draftOf(scope, day)) drafts.update((all) => all.filter((one) => !isOf(scope, day)(one)));
}

/**
 * The words to go on with. Where the entry was changed elsewhere meanwhile, such as in another tab, its
 * new words stand in front: saving the draft alone would take them away.
 */
export function wordsOf(draft: JournalDraft, entry: DiaryEntry | null | undefined): JournalWords {
	const { content, tags, isPrivate, images, signatures } = draft;
	if (!entry || entry.updatedAt === draft.began || entry.content === content) return { content, tags, isPrivate, images, signatures };
	return {
		content: [entry.content, content].filter((part) => part.trim()).join('\n\n'),
		tags: [...new Set([...(entry.tags ?? []), ...tags.split(',').map((tag) => tag.trim())].filter(Boolean))].join(', '),
		isPrivate: isPrivate || entry.isPrivate,
		images: [...new Set([...(entry.images ?? []), ...images])],
		signatures: [...(entry.signatures ?? []), ...(signatures ?? []).filter((one) => !entry.signatures?.some((other) => other.name === one.name))]
	};
}

if (typeof window !== 'undefined') window.addEventListener('beforeunload', (event) => {
	if (!get(drafts).length) return;
	event.preventDefault();
	event.returnValue = '';
});
