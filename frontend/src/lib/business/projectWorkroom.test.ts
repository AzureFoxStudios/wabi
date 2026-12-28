import { expect, test } from 'bun:test';
import { inOrder, minutesAgo, type CheckIn } from './projectWorkroom';

const row = (userId: number, state: CheckIn['state'], fresh: boolean, heardAtMicros = 0): CheckIn =>
	({ userId, byAi: false, state, taskId: null, taskTitle: null, note: '', freeFor: null, sinceMicros: 0, heardAtMicros, freshUntilMicros: 0, fresh });

test('who needs a person comes first, and who went silent last', () => {
	const people = [row(1, 'free', true), row(2, 'needs_person', false), row(3, 'working', true, 5), row(4, 'working', true, 9), row(5, 'needs_person', true)];
	expect(inOrder(people).map((one) => one.userId)).toEqual([5, 4, 3, 1, 2]);
});

test('a server clock that runs ahead is no negative time', () => {
	expect(minutesAgo(0, 150_000_000)).toBe(2);
	expect(minutesAgo(900_000_000, 0)).toBe(0);
});
