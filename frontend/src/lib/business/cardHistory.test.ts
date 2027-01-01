import { expect, test } from 'bun:test';
import { withNewVersions } from './cardHistory';

const at = (taskId: string, revision: number, status = 'todo') => ({ taskId, revision, status });

test('a card that changed once brings the history on by itself', () => {
	const history = [at('dig', 1), at('plant', 1), at('dig', 2)];
	expect(withNewVersions(history, [at('dig', 2), at('plant', 1)])).toBe(history);
	const now = withNewVersions(history, [at('dig', 3, 'done'), at('plant', 1), at('water', 1)]);
	expect(now).toEqual([...history, at('dig', 3, 'done'), at('water', 1)]);
	expect(withNewVersions(now!, [at('dig', 3, 'done'), at('plant', 1), at('water', 1)])).toBe(now!);
});

test('without a version in between, only the server has the history', () => {
	const history = [at('dig', 1), at('plant', 1)];
	expect(withNewVersions(history, [at('dig', 3), at('plant', 1)])).toBeNull();
	expect(withNewVersions(history, [at('dig', 1), at('plant', 1), at('water', 2)])).toBeNull();
	// A backup was put back: the card is older than what is here.
	expect(withNewVersions([at('dig', 1), at('dig', 2)], [at('dig', 1)])).toBeNull();
});

test('a project whose cards were never changed needs no history from the server', () => {
	expect(withNewVersions([], [at('dig', 1), at('plant', 1)])).toHaveLength(2);
	expect(withNewVersions([], [at('dig', 2)])).toBeNull();
});
