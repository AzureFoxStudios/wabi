import { expect, test } from 'bun:test';
import { defaultLens, ink, throughLens } from './projectColors';
const rows = [
	{ status: 'done', priority: 'medium', assigneeUserId: null },
	{ status: 'todo', priority: 'urgent', assigneeUserId: 29 },
	{ status: 'todo', priority: 'high', assigneeUserId: 29 }
];
test('coloring alone preserves completed, unassigned and source order', () => {
	expect(throughLens(rows, defaultLens())).toEqual(rows);
	expect(throughLens(rows, { mode: 'priority', grouped: true, filter: '' })).toEqual([rows[1], rows[2], rows[0]]);
	expect(rows[0].status).toBe('done');
	expect(throughLens(rows, { mode: 'assignee', grouped: false, filter: 'none' })).toEqual([rows[0]]);
	expect(throughLens(rows, { mode: 'status', grouped: true, filter: 'todo' })).toEqual(rows.slice(1));
	expect(ink('assignee', 'none')).toBe('var(--w-mute)');
	expect(ink('assignee', '29')).toBe('var(--w-accent)');
});
