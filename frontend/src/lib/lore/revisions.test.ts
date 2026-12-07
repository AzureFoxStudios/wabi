import { describe, expect, test } from 'bun:test';
import { normalizeLoreRevisions } from './revisions';

describe('normalizeLoreRevisions', () => {
	test('native repos: the server sends authorUserId, the app reads authorId', () => {
		const [revision] = normalizeLoreRevisions([{ hash: 'abc', message: 'Fix jump', authorUserId: 12, timestamp: 1765090000000 }]);
		expect(revision.authorId).toBe(12);
		expect(revision.authorName).toBeUndefined();
		expect(revision.timestamp).toBe(1765090000000);
	});
	test('mirror repos: a git author name is kept when there is no Wabi user', () => {
		const [revision] = normalizeLoreRevisions([{ hash: 'def', message: 'Import', author: 'dotRonin', timestamp: '1765090000' }]);
		expect(revision.authorId).toBe(0);
		expect(revision.authorName).toBe('dotRonin');
		expect(revision.timestamp).toBe(1765090000);
	});
	test('an older server that already says authorId still works', () => {
		expect(normalizeLoreRevisions([{ hash: 'g', message: '', authorId: 3, timestamp: 1 }])[0].authorId).toBe(3);
	});
	test('missing or junk authors read as unknown, and a non-list is empty', () => {
		expect(normalizeLoreRevisions([{ hash: 'h', authorUserId: null }])[0].authorId).toBe(0);
		expect(normalizeLoreRevisions([{ hash: 'i', authorUserId: 'x', author: '  ' }])[0]).toMatchObject({ authorId: 0 });
		expect(normalizeLoreRevisions({ error: 'nope' })).toEqual([]);
	});
});
