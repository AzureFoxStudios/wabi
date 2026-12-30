import { expect, test } from 'bun:test';
import { boardNext } from './boardNext';

const work = (taskId: string) => ({ taskId, title: taskId, status: 'todo', priority: 'medium', assigneeUserId: null as number | null,
	isArchived: false, dueDateMillis: null as number | null, createdAtMicros: 5 });
const next = (cards: Parameters<typeof boardNext>[0], me: number | null = 7) => boardNext(cards, me)?.taskId;

test('what a jam entry cannot do without comes first, and of those the one others wait for', () => {
	const picker = { ...work('picker'), priority: 'urgent', status: 'in_progress', assigneeUserId: 7 };
	const release = { ...work('build'), title: '[JAM MUST] Export' };
	const check = { ...work('verify'), title: '[Jam must] Verify', stillWaitingOn: ['build'] };
	expect(next([picker, { ...release, taskId: 'other' }, check, release])).toBe('build');
});
test('never a card that is blocked, waits, needs a decision, is over or that somebody else holds', () => {
	const card = work('test');
	expect(boardNext([{ ...card, blockedReason: 'waiting' }, { ...card, stillWaitingOn: ['x'] },
		{ ...card, decision: {} }, { ...card, isArchived: true }, { ...card, status: 'done' }, { ...card, status: 'ideas' },
		{ ...card, assigneeUserId: 8 }], 7)).toBeNull();
	expect(next([{ ...card, assigneeUserId: 8 }], null)).toBeUndefined();
});
test('yours, then the most urgent, the one that frees most, the first one due and the oldest', () => {
	const cards = [
		{ ...work('young'), createdAtMicros: 9 }, work('old'), { ...work('due'), dueDateMillis: 10, createdAtMicros: 9 },
		{ ...work('frees'), createdAtMicros: 9 }, { ...work('urgent'), priority: 'urgent', createdAtMicros: 9 },
		{ ...work('mine'), priority: 'low', assigneeUserId: 7, createdAtMicros: 9 },
		{ ...work('waits'), status: 'ideas', stillWaitingOn: ['frees'] }
	];
	for (const first of ['mine', 'urgent', 'frees', 'due', 'old', 'young']) {
		expect(next(cards)).toBe(first);
		cards.splice(cards.findIndex(card => card.taskId === first), 1);
	}
	expect(next(cards)).toBeUndefined();
});
