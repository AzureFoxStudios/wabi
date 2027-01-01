import { beforeEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { draftOf, dropDraft, hasDrafts, journalDrafts, keepDraft, wordsFrom, wordsOf, type JournalDraft } from './journalDrafts';
import type { DiaryEntry } from './types';

const draft = (more: Partial<JournalDraft> = {}): JournalDraft => ({ scope: 'ann', day: 1, began: wordsFrom(), content: 'Half a sentence', tags: '', isPrivate: false, images: [], signatures: [], ...more });
const entry = (more: Partial<DiaryEntry> = {}) => ({ id: 'e1', date: 1, content: 'Rain.', isPrivate: false, createdBy: '1', createdAt: 5, updatedAt: 5, ...more }) as DiaryEntry;

beforeEach(() => { for (const one of get(journalDrafts)) dropDraft(one.scope, one.day); });

test('there is one draft per day and per Planner, the newest', () => {
	keepDraft(draft()); keepDraft(draft({ content: 'A whole one.' })); keepDraft(draft({ day: 2 })); keepDraft(draft({ scope: 'ben', content: 'Of ben' }));
	expect(draftOf('ann', 1)?.content).toBe('A whole one.');
	dropDraft('ann', 1);
	expect(draftOf('ann', 1)).toBeUndefined();
	expect(get(journalDrafts).map(({ scope, day }) => [scope, day])).toEqual([['ann', 2], ['ben', 1]]);
});

test('asking before closing is for whoever is here', () => {
	keepDraft(draft({ scope: 'ben' }));
	expect([hasDrafts('ann'), hasDrafts('ben'), hasDrafts(undefined)]).toEqual([false, true, false]);
});

const saved = entry({ content: 'Rain.', tags: ['weather'], images: ['a'] }), began = wordsFrom(saved);

test('an entry that did not change, or is gone, leaves the draft as it was', () => {
	const mine = draft({ ...began, content: 'Rain. And hail.', tags: 'garden', began });
	for (const now of [saved, null, undefined]) expect(wordsOf(mine, now)).toEqual({ content: 'Rain. And hail.', tags: 'garden', isPrivate: false, images: ['a'], signatures: [] });
});

test('what another tab changed meanwhile stays, and nothing stands there twice', () => {
	const now = entry({ content: 'Rain.', tags: ['weather', 'roof'], images: ['a', 'b'], isPrivate: true, updatedAt: 9 });
	expect(wordsOf(draft({ ...began, content: 'Rain. And hail.', began }), now)).toEqual({ content: 'Rain. And hail.', tags: 'weather, roof', isPrivate: true, images: ['a', 'b'], signatures: [] });
	// Only a tag here, only the words there.
	expect(wordsOf(draft({ ...began, tags: 'garden', began }), entry({ content: 'Sun.', tags: ['weather'], images: [], updatedAt: 9 }))).toEqual({ content: 'Sun.', tags: 'garden', isPrivate: false, images: [], signatures: [] });
});

test('where both changed the same, both stay', () => {
	const now = entry({ content: 'Sun.', tags: ['sky'], images: ['a', 'b'], updatedAt: 9 });
	expect(wordsOf(draft({ content: 'Hail.', tags: 'garden', images: ['a', 'c'], began }), now)).toEqual({ content: 'Sun.\n\nHail.', tags: 'sky, garden', isPrivate: false, images: ['a', 'b', 'c'], signatures: [] });
	// A new entry on both sides.
	expect(wordsOf(draft({ content: 'Hail.' }), entry({ content: 'Sun.' })).content).toBe('Sun.\n\nHail.');
});
