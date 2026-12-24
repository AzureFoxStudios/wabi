import { describe, expect, test } from 'bun:test';
import { cardDraft, cardFields, draftChanged, mergeCardDraft, type ProjectCard } from './sharedCards';

const noon = (day: string) => new Date(`${day}T12:00:00`).getTime();
const card: ProjectCard = {
	taskId: 'task_1', channelId: 'ch_1', title: 'Fire the second kiln', description: 'Cone 6',
	status: 'in_progress', priority: 'high', dueDateMillis: noon('2026-12-24'), assigneeUserId: 7,
	createdByUserId: 1, updatedByUserId: 7, notes: 'Shelf C is cracked',
	checklist: [{ id: 'a', title: 'Load', done: true }], relatedTaskIds: ['task_2'], humanEstimateMinutes: 90,
	createdAtMicros: 1, updatedAtMicros: 2, revision: 3, isArchived: false,
	blockedReason: 'Waiting on cones', decision: { question: 'Slow cool?', fallback: 'Yes', deadlineMillis: noon('2026-12-23') }
};

describe('shared card drafts', () => {
	test('opening and saving a card unchanged sends back exactly what it held', () => {
		const fields = cardFields(cardDraft(card));
		const { title, description, status, priority, dueDateMillis, assigneeUserId, notes, checklist, relatedTaskIds, humanEstimateMinutes, blockedReason, decision } = card;
		expect(fields).toEqual({ title, description, status, priority, dueDateMillis, assigneeUserId, notes, checklist, relatedTaskIds, humanEstimateMinutes, blockedReason: blockedReason ?? null, decision: decision ?? null });
	});

	test('a new card starts empty in the lane it was added from', () => {
		expect(cardFields(cardDraft(null, 'ideas'))).toEqual({
			title: '', description: '', status: 'ideas', priority: 'medium', dueDateMillis: null, assigneeUserId: null,
			notes: '', checklist: [], relatedTaskIds: [], humanEstimateMinutes: null, blockedReason: null, decision: null
		});
	});

	test('archiving keeps the other edits', () => {
		const draft = { ...cardDraft(card), notes: 'Done with it' };
		expect(cardFields(draft, 'archived')).toMatchObject({ status: 'archived', notes: 'Done with it', priority: 'high' });
	});

	test('a decision needs its switch and a question; a cleared estimate is no estimate', () => {
		expect(cardFields({ ...cardDraft(card), needsDecision: false }).decision).toBeNull();
		expect(cardFields({ ...cardDraft(card), decisionQuestion: '  ' }).decision).toBeNull();
		expect(cardFields({ ...cardDraft(card), estimateHours: null }).humanEstimateMinutes).toBeNull();
		expect(cardFields({ ...cardDraft(card), estimateHours: 0 }).humanEstimateMinutes).toBe(0);
	});

	test('a draft never edits the card it came from', () => {
		const draft = cardDraft(card);
		draft.checklist[0].title = 'Unload';
		draft.relatedTaskIds.push('task_9');
		expect(card.checklist[0].title).toBe('Load');
		expect(card.relatedTaskIds).toEqual(['task_2']);
		expect(draftChanged(draft, cardDraft(card))).toBe(true);
		expect(draftChanged(cardDraft(card), cardDraft(card))).toBe(false);
	});
});

test('two people edit one card: each keeps what only they changed, and the same field is named', () => {
	const base = cardDraft(null);
	const opened = { ...base, title: 'Poster', description: 'A4', notes: '' };
	const mine = { ...opened, description: 'A3, in colour', notes: 'ask Lin' };
	const theirs = { ...opened, title: 'Poster for May', description: 'A2' };
	const { draft, both } = mergeCardDraft(opened, mine, theirs);
	expect(draft).toEqual({ ...opened, title: 'Poster for May', description: 'A3, in colour', notes: 'ask Lin' });
	expect(both).toEqual(['description']);
	expect(mergeCardDraft(opened, theirs, theirs).both).toEqual([]);
});
