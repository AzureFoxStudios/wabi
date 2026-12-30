import { expect, test } from 'bun:test';
import { boardNext } from './boardNext';

const work = (taskId: string) => ({ taskId, title: taskId, status: 'todo', priority: 'medium',
	isArchived: false, dueDateMillis: null, updatedAtMicros: 1 });
test('an actionable jam requirement releasing other work beats the stale in-progress picker', () => {
	const picker = { ...work('picker'), priority: 'high', status: 'in_progress' };
	const release = { ...work('build'), title: '[JAM MUST] Export' };
	const check = { ...work('verify'), title: '[JAM MUST] Verify', stillWaitingOn: ['build'] };
	expect(boardNext([picker, { ...release, taskId: 'other' }, check, release])).toBe(release);
	expect(boardNext([picker, check, work('build')])?.taskId).toBe('build');
});
test('never recommend blocked, waiting, decision, archived or closed cards', () => {
	const card = work('test');
	expect(boardNext([{ ...card, blockedReason: 'waiting' }, { ...card, stillWaitingOn: ['x'] },
		{ ...card, decision: {} }, { ...card, isArchived: true }, { ...card, status: 'done' }])).toBeNull();
});
test('priority, due date and recency break ties without mutating the board', () => {
	const cards = [work('a'), { ...work('b'), updatedAtMicros: 10 }];
	expect(boardNext(cards)?.taskId).toBe('b');
	expect(boardNext([{ ...cards[0], dueDateMillis: 10 }, cards[1]])?.taskId).toBe('a');
	expect(boardNext([{ ...cards[0], priority: 'urgent' }, cards[1]])?.taskId).toBe('a');
	expect(cards[0].taskId).toBe('a');
});
