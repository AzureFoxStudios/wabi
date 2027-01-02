import { expect, test } from 'bun:test';
import { changedFields } from './changedFields';

test('only what the form changed is saved, also a field that was emptied', () => {
	const opened = { title: 'Tiles', status: 'todo', dueDate: 5 as number | undefined, tags: ['a'], note: undefined as string | undefined };
	expect(changedFields(opened, { ...opened, tags: ['a'] })).toEqual({});
	const changes = changedFields(opened, { title: 'Tiles, grey', status: 'todo', dueDate: undefined, tags: ['a', 'b'], note: undefined });
	expect(Object.keys(changes)).toEqual(['title', 'dueDate', 'tags']);
	expect({ ...opened, status: 'done', ...changes }).toEqual({ title: 'Tiles, grey', status: 'done', dueDate: undefined, tags: ['a', 'b'], note: undefined });
});
