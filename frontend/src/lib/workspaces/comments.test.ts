import { expect, test } from 'bun:test';
import { answersTo, fullOf, stillOpen } from './comments';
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
test('a file is full with 200 open ones, 500 altogether or too much text, and on an older server with 200 of any kind', () => {
	const many = (count: number, state: string, body = '') => Array.from({ length: count }, (_, at) => ({ ...comment(`${state}${at}`, null, state), body }));
	expect([fullOf(many(199, 'open'), 'open'), fullOf(many(200, 'open'), 'open')]).toEqual([null, 'open']);
	expect([fullOf(many(499, 'resolved'), 'open'), fullOf(many(500, 'resolved'), 'open')]).toEqual([null, 'kept']);
	expect([fullOf(many(200, 'resolved'), 'open'), fullOf(many(200, 'resolved'), 'all'), fullOf(many(199, 'resolved'), 'all')]).toEqual([null, 'kept', null]);
	expect(fullOf([...many(200, 'open'), ...many(300, 'resolved')], 'open')).toBe('kept'); // resolving one makes no room then
	const thai = 'ก'.repeat(8192);
	expect([fullOf(many(290, 'resolved', thai), 'open'), fullOf(many(300, 'resolved', thai), 'open')]).toEqual([null, 'kept']);
});
