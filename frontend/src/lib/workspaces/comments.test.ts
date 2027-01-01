import { expect, test } from 'bun:test';
import { answersTo, stillOpen } from './comments';
import type { Review } from './bridge';

const comment = (id: string, parentId: string | null = null, state = 'open'): Review => ({ id, parentId, state, authorUserId: 1, authorName: 'Ben', kind: 'comment', body: id, anchor: null, proposal: null, createdAt: 0 });
// The same list as in the server's own test (workspace.rs, review_tests).
const list = [comment('1'), comment('2', null, 'resolved'), comment('3', '2'), comment('4', '3'), comment('5', '1'), comment('6', '1', 'resolved'), comment('7', null, 'accepted'), comment('8', null, 'rejected')];

test('a comment that is dealt with counts no more, and neither do its answers', () => {
	expect(stillOpen(list)).toBe(2);
	expect(stillOpen([])).toBe(0);
});
test('with a comment go its answers and the answers to those, and nothing else', () => {
	expect(answersTo(list, '2').map((item) => item.id)).toEqual(['3', '4']);
	expect(answersTo(list, '4')).toEqual([]);
});
