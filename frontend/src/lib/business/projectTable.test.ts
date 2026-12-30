import { expect, test } from 'bun:test';
import { defaultLens } from './projectColors';
import { tableRows } from './projectTable';
import type { ProjectCard } from './sharedCards';

const card = (taskId: string, title: string, status: string, assigneeUserId: number | null, description = '') =>
	({ taskId, title, status, priority: 'medium', assigneeUserId, description }) as ProjectCard;
const cards = [card('a1', 'Order bags', 'todo', 1), card('b2', 'Paint sign', 'done', 2, 'Blue bags in the back'), card('c3', 'Pack van', 'todo', null)];
const owner = (item: ProjectCard) => item.assigneeUserId === 1 ? 'Mina' : item.assigneeUserId === 2 ? 'Theo' : 'Unassigned';
const ids = (query: string, filter = '') => tableRows(cards, { ...defaultLens(), filter }, query, owner).map(item => item.taskId);

test('the field looks in the title, text, id and person, and works together with the chosen group', () => {
	expect(ids('  ')).toEqual(['a1', 'b2', 'c3']);
	expect(ids('BAGS')).toEqual(['a1', 'b2']);
	expect(ids('theo')).toEqual(['b2']);
	expect(ids('c3')).toEqual(['c3']);
	expect(ids('unassigned')).toEqual(['c3']);
	expect(ids('bags', 'todo')).toEqual(['a1']);
	expect(ids('nothing')).toEqual([]);
});
