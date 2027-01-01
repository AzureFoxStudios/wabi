/**
 * What somebody writes in the Journal and has not saved: one draft for each day. Going to another day,
 * out of the Planner or a reload takes none of it (draftShelf.ts). New pictures stay in the page's
 * memory only, so with those the browser asks before a reload.
 */
import { askBeforeLeaving } from '$lib/askBeforeLeaving';
import { onSignedOutHere } from '$lib/authSession';
import { composerDraftRealm } from '$lib/composerDraftState';
import { ComposerDraftMemory } from '$lib/composerDrafts';
import { DraftShelf, ON_THIS_DEVICE } from '$lib/draftShelf';
import { isPersonalWorkspace } from './personalWorkspace';
import type { ItemSignature } from './types';

export interface JournalWords { content: string; tags: string; isPrivate: boolean; signatures: ItemSignature[] }
/** `words` and `images` are null while they are as in the saved entry. `on` is when that one was saved, or 0 when the day was empty, and `began` what it said. */
export interface JournalDraft { words: JournalWords | null; images: string[] | null; on: number; began?: JournalStart }
/** The pictures are missing after a reload: then none were chosen here either. */
export interface JournalStart extends JournalWords { images?: string[] }

/** The personal Planner belongs to the device: it has no account and no sign-out. */
const realm = () => (isPersonalWorkspace() ? JSON.stringify([ON_THIS_DEVICE, 'user', 'personal']) : composerDraftRealm());

const wordsIn = (words: JournalWords): JournalWords => ({ content: words.content, tags: String(words.tags ?? ''), isPrivate: words.isPrivate === true, signatures: Array.isArray(words.signatures) ? words.signatures : [] });

/** A very long day goes to the device without what it said before. Its words matter more than how well they merge. */
const BOTH_FIT = 180_000;

export const journalDrafts = new ComposerDraftMemory<JournalDraft>(realm, new DraftShelf<JournalDraft>('journal',
	({ words, on, began }) => words && { ...words, on, began: began && on && words.content.length + began.content.length < BOTH_FIT ? { ...began, images: undefined } : undefined },
	(words: JournalWords & { on: number; began?: JournalWords }) => {
		if (typeof words?.content !== 'string' || typeof words.tags !== 'string') throw new Error('damaged');
		return { words: wordsIn(words), images: null, on: Number(words.on) || 0, began: typeof words.began?.content === 'string' ? wordsIn(words.began) : undefined };
	},
	({ images }) => images === null));
askBeforeLeaving(() => journalDrafts.wouldBeLost());
onSignedOutHere(() => journalDrafts.clear());

const ROOM = 'journal';
/** 2026-09-23, as the writer's own clock has it. */
export const dayOf = (date: Date | number): string => new Date(date).toLocaleDateString('sv');
export const openJournalDraft = (day: string) => journalDrafts.open(ROOM, () => true, day);
export const dropJournalDraft = (day: string): void => journalDrafts.drop(ROOM, day);
/** What was saved while nobody has the editor open any more. Words typed since stay. */
export function dropSavedJournalDraft(day: string, words: JournalWords): void {
	const there = journalDrafts.peek(ROOM, day);
	if (there?.words && !there.images && JSON.stringify(there.words) === JSON.stringify(words)) dropJournalDraft(day);
}
export const journalDraftsAreKept = (): boolean => journalDrafts.keeps(ROOM);
/** The days with something that is not saved, newest first. */
export function unsavedJournalDays(): string[] {
	const pictures = journalDrafts.all().filter(({ value }) => value.images !== null).map(({ surface }) => surface);
	return [...new Set([...journalDrafts.places(ROOM), ...pictures])].sort().reverse();
}
/** What is written for a day and not saved. */
export const journalText = (day: string): string => journalDrafts.peek(ROOM, day)?.words?.content ?? '';
