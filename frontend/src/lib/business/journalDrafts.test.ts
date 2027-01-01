import { beforeEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { draftOf, dropDraft, journalDrafts, keepDraft, wordsOf, type JournalDraft } from './journalDrafts';
import type { DiaryEntry } from './types';

const draft = (more: Partial<JournalDraft> = {}): JournalDraft => ({ scope: 'ann', day: 1, began: null, content: 'Half a sentence', tags: '', isPrivate: false, images: [], signatures: [], ...more });
const entry = (more: Partial<DiaryEntry> = {}) => ({ id: 'e1', date: 1, content: 'Rain.', isPrivate: false, createdBy: '1', createdAt: 5, updatedAt: 5, ...more }) as DiaryEntry;

beforeEach(() => { for (const one of get(journalDrafts)) dropDraft(one.scope, one.day); });

test('there is one draft per day and per Planner, the newest', () => {
	keepDraft(draft()); keepDraft(draft({ content: 'A whole one.' })); keepDraft(draft({ day: 2 })); keepDraft(draft({ scope: 'ben', content: 'Of ben' }));
	expect(draftOf('ann', 1)?.content).toBe('A whole one.');
	dropDraft('ann', 1);
	expect(draftOf('ann', 1)).toBeUndefined();
	expect(get(journalDrafts).map(({ scope, day }) => [scope, day])).toEqual([['ann', 2], ['ben', 1]]);
});

test('an entry that did not change, or is gone, leaves the draft as it was', () => {
	const mine = draft({ began: 5, tags: 'garden' });
	for (const now of [entry(), null, undefined]) expect(wordsOf(mine, now)).toMatchObject({ content: 'Half a sentence', tags: 'garden' });
});

test('an entry that was changed elsewhere meanwhile loses nothing', () => {
	const now = entry({ content: 'Rain, then sun.', updatedAt: 9, tags: ['weather'], images: ['a'], isPrivate: true, signatures: [{ name: 'Ann' }] as DiaryEntry['signatures'] });
	expect(wordsOf(draft({ began: 5, tags: 'garden, weather', images: ['a', 'b'] }), now)).toEqual({
		content: 'Rain, then sun.\n\nHalf a sentence', tags: 'weather, garden', isPrivate: true, images: ['a', 'b'], signatures: [{ name: 'Ann' }] as DiaryEntry['signatures']
	});
});
