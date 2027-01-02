import { describe, expect, test } from 'bun:test';
import { cardDraft, cardFields, cardHandoff, draftChanged, mergeCardDraft, mergeChecklist, type ProjectCard } from './sharedCards';

const noon = (day: string) => new Date(`${day}T12:00:00`).getTime();
function inZone<T>(zone: string, run: () => T): T {
	const previous = process.env.TZ;
	process.env.TZ = zone;
	try {
		return run();
	} finally {
		if (previous === undefined) delete process.env.TZ;
		else process.env.TZ = previous;
	}
}
const card: ProjectCard = {
	taskId: 'task_1', channelId: 'ch_1', title: 'Fire the second kiln', description: 'Cone 6',
	status: 'in_progress', priority: 'high', dueDateMillis: noon('2026-12-24'), assigneeUserId: 7,
	createdByUserId: 1, updatedByUserId: 7, notes: 'Shelf C is cracked',
	checklist: [{ id: 'a', title: 'Load', done: true }], relatedTaskIds: ['task_2'], waitsOnTaskIds: ['task_3'], humanEstimateMinutes: 90,
	createdAtMicros: 1, updatedAtMicros: 2, revision: 3, isArchived: false,
	blockedReason: 'Waiting on cones', decision: { question: 'Slow cool?', fallback: 'Yes', deadlineMillis: noon('2026-12-23') }
};

describe('shared card drafts', () => {
	test('opening and saving a card unchanged sends back exactly what it held', () => {
		const fields = cardFields(cardDraft(card));
		const { title, description, status, priority, dueDateMillis, assigneeUserId, notes, checklist, relatedTaskIds, waitsOnTaskIds, humanEstimateMinutes, blockedReason, decision } = card;
		expect(fields).toEqual({ title, description, status, priority, dueDateMillis, assigneeUserId, notes, checklist, relatedTaskIds, waitsOnTaskIds: waitsOnTaskIds!, humanEstimateMinutes, blockedReason: blockedReason ?? null, decision: decision ?? null });
	});

	test('a new card starts empty in the lane it was added from', () => {
		expect(cardFields(cardDraft(null, 'ideas'))).toEqual({
			title: '', description: '', status: 'ideas', priority: 'medium', dueDateMillis: null, assigneeUserId: null,
			notes: '', checklist: [], relatedTaskIds: [], waitsOnTaskIds: [], humanEstimateMinutes: null, blockedReason: null, decision: null
		});
	});

	test.each(['Pacific/Auckland', 'Pacific/Kiritimati', 'Asia/Bangkok', 'Europe/Berlin', 'America/Los_Angeles'])('dates stay where they are when a card is opened and saved in %s', (zone) => {
		inZone(zone, () => {
			for (const day of ['2026-06-30', '2026-12-31']) {
				let held: ProjectCard = { ...card, dueDateMillis: noon(day), decision: { ...card.decision!, deadlineMillis: noon(day) } };
				expect([cardDraft(held).dueDate, cardDraft(held).decisionDeadline]).toEqual([day, day]);
				for (let saves = 0; saves < 3; saves++) held = { ...held, ...cardFields(cardDraft(held)) };
				expect([held.dueDateMillis, held.decision?.deadlineMillis]).toEqual([noon(day), noon(day)]);
			}
		});
	});

	test('the form names the day the board names, also for a plain date set by an app', () => {
		for (const zone of ['America/Los_Angeles', 'Pacific/Auckland']) {
			inZone(zone, () => expect(cardDraft({ ...card, dueDateMillis: Date.parse('2026-12-31') }).dueDate).toBe('2026-12-31'));
		}
	});

	test('saving a card dated by a teammate far away does not move its day for them', () => {
		const theirs = inZone('Europe/Berlin', () => noon('2026-12-30'));
		const held: ProjectCard = { ...card, dueDateMillis: theirs, decision: { ...card.decision!, deadlineMillis: theirs } };
		inZone('Pacific/Auckland', () => {
			const draft = { ...cardDraft(held), notes: 'Read' };
			const kept = cardFields(draft, draft.status, held);
			expect([kept.dueDateMillis, kept.decision?.deadlineMillis]).toEqual([theirs, theirs]);
			const moved = cardFields({ ...draft, dueDate: '2027-01-02', decisionDeadline: '' }, draft.status, held);
			expect([moved.dueDateMillis, moved.decision?.deadlineMillis]).toEqual([noon('2027-01-02'), null]);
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

test('a checklist two people work on keeps what both did, and says so where that cannot be', () => {
	const point = (id: string, title = id, done = false) => ({ id, title, done });
	const opened = [point('a'), point('b'), point('c')];
	const merge = (mine: typeof opened, theirs: typeof opened) => { const { list, clash } = mergeChecklist(opened, mine, theirs); return [list.map((item) => `${item.done ? '+' : ''}${item.title}`).join(' '), clash]; };
	// Their tick, my new words at another point and at the same one.
	expect(merge([point('a'), point('b', 'B'), point('c')], [point('a', 'a', true), point('b'), point('c')])).toEqual(['+a B c', false]);
	expect(merge([point('a', 'A'), point('b'), point('c')], [point('a', 'a', true), point('b'), point('c')])).toEqual(['+A b c', false]);
	// New points of both, each where it was put.
	expect(merge([point('x'), ...opened], [point('a'), point('y'), point('b'), point('c')])).toEqual(['x a y b c', false]);
	// One moves, the other one ticks; either way round.
	expect(merge([point('c'), point('a'), point('b')], [point('a'), point('b', 'b', true), point('c')])).toEqual(['c a +b', false]);
	expect(merge([point('a'), point('b', 'b', true), point('c')], [point('c'), point('a'), point('b')])).toEqual(['c a +b', false]);
	// Taken away by one: gone, unless the other one worked on it.
	expect(merge([point('a'), point('c')], [point('a', 'a', true), point('b'), point('c')])).toEqual(['+a c', false]);
	expect(merge([point('a'), point('c')], [point('a'), point('b', 'B'), point('c')])).toEqual(['a B c', true]);
	expect(merge([point('a'), point('b', 'B'), point('c')], [point('a'), point('c')])).toEqual(['a B c', true]);
	// Both wrote something else at the same point: mine stays, and it is told.
	expect(merge([point('a', 'mine'), point('b'), point('c')], [point('a', 'theirs'), point('b'), point('c')])).toEqual(['mine b c', true]);
});

test('a question one person took away while the other one worked on it is told, and nobody loses words without a sign', () => {
	const opened = cardDraft(card);
	const without = { ...opened, needsDecision: false, decisionQuestion: '', decisionFallback: '', decisionDeadline: '' };
	const asked = { ...opened, decisionQuestion: 'Slow cool, or wait a day?' };
	// I took it away, they changed it: theirs is told.
	expect(mergeCardDraft(opened, without, asked)).toEqual({ draft: without, both: ['needsDecision'] });
	expect(mergeCardDraft(opened, { ...opened, needsDecision: false }, asked)).toEqual({ draft: { ...opened, needsDecision: false }, both: ['needsDecision'] });
	// They took it away, I changed it: my question stays one.
	expect(mergeCardDraft(opened, asked, without)).toEqual({ draft: asked, both: ['needsDecision'] });
	// Nobody else touched it.
	expect(mergeCardDraft(opened, { ...opened, title: 'x' }, without)).toEqual({ draft: { ...without, title: 'x' }, both: [] });
});

describe('saved project handoff', () => {
	test('exports only saved work fields, with a pending decision and no estimate or execution claim', () => {
		const linked = { ...card, taskId: 'task_2', title: 'Glaze', notes: 'unrelated' };
		const text = cardHandoff(card, [linked], [{ id: 7, name: 'Ada', isBot: true }]);
		expect(text).toBe(JSON.stringify({
			channelId: 'ch_1', taskId: 'task_1', revision: 3, title: 'Fire the second kiln',
			description: 'Cone 6', status: 'in_progress', priority: 'high',
			assignee: { id: 7, name: 'Ada' }, dueDate: '2026-12-24', blockedReason: 'Waiting on cones',
			decision: { state: 'pending', question: 'Slow cool?', proposedFallback: 'Yes', deadline: '2026-12-23' },
			checklist: [{ title: 'Load', done: true }], notes: 'Shelf C is cracked',
			linkedCards: [{ taskId: 'task_2', title: 'Glaze', status: 'in_progress' }]
		}, null, 2));
	});

	test('keeps unknown IDs without exposing archived or other project details', () => {
		const text = cardHandoff({ ...card, relatedTaskIds: ['a', 'b', 'c'], decision: null, blockedReason: null,
			dueDateMillis: null, notes: 'line\n"decision"\u202e' }, [
			{ ...card, taskId: 'a', title: 'secret', isArchived: true },
			{ ...card, taskId: 'b', title: 'secret', channelId: 'other' }
		], []);
		expect(text).not.toContain('secret');
		expect(text).toContain('line\\n\\"decision\\"\\u202e');
		expect(JSON.parse(text)).toMatchObject({
			assignee: { id: 7, name: null }, decision: null, blockedReason: null, dueDate: null,
			linkedCards: [{ taskId: 'a', archived: true }, { taskId: 'b', unavailable: true }, { taskId: 'c', unavailable: true }]
		});
		expect(JSON.parse(cardHandoff({ ...card, assigneeUserId: null }, [], [])).assignee).toBeNull();
	});
});
