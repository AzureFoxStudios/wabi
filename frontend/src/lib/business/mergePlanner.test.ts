import { expect, test } from 'bun:test';
import { mergePlanner } from './mergePlanner';
import type { BusinessDataSnapshot, DiaryEntry, Todo } from './types';

const task = (id: string, title: string, more: Partial<Todo> = {}): Todo => ({ id, title, status: 'todo', priority: 'medium', createdAt: 1, updatedAt: 1, createdBy: '1', ...more });
const noon = new Date(2027, 0, 1, 12).getTime();
const day = (id: string, content: string, more: Partial<DiaryEntry> = {}): DiaryEntry => ({ id, date: noon, content, isPrivate: false, createdBy: '1', createdAt: 1, updatedAt: 1, ...more });
const all = (more: Partial<BusinessDataSnapshot> = {}): BusinessDataSnapshot => ({ todos: [], calendarEvents: [], diaryEntries: [], projects: [], sprints: [], kanbanColumns: [], resources: [], tags: [], graphEdges: [], ...more });
const todos = (base: Todo[], mine: Todo[], theirs: Todo[]) => mergePlanner(all({ todos: base }), all({ todos: mine }), all({ todos: theirs })).todos;

test('what each window added, changed and removed is all there', () => {
	const base = [task('a', 'Tiles'), task('b', 'Paint'), task('c', 'Floor'), task('d', 'Lamp')];
	const mine = [task('a', 'Tiles', { status: 'done', updatedAt: 5 }), task('b', 'Paint'), task('d', 'Lamp'), task('m', 'Mine')];
	const theirs = [task('a', 'Tiles'), task('b', 'Paint, two coats', { updatedAt: 6 }), task('c', 'Floor'), task('t', 'Theirs')];
	expect(todos(base, mine, theirs).map(({ id, title, status }) => [id, title, status])).toEqual([
		['a', 'Tiles', 'done'], ['b', 'Paint, two coats', 'todo'], ['t', 'Theirs', 'todo'], ['m', 'Mine', 'todo']
	]);
});
test('one thing changed in both windows: field by field, and the one that saves now where both changed the same', () => {
	const base = [task('a', 'Tiles', { description: 'grey' })];
	const mine = [task('a', 'Tiles, two boxes', { description: 'grey', status: 'done', updatedAt: 5 })];
	const theirs = [task('a', 'Tiles, three boxes', { updatedAt: 9, priority: 'high' })];
	expect(todos(base, mine, theirs)).toEqual([task('a', 'Tiles, two boxes', { status: 'done', priority: 'high', updatedAt: 10 })]);
});
test('a thing removed in one window stays when the other one has worked on it', () => {
	const base = [task('a', 'Tiles'), task('b', 'Paint')];
	expect(todos(base, [task('b', 'Paint, green')], [task('a', 'Tiles, grey')]).map(({ title }) => title).sort()).toEqual(['Paint, green', 'Tiles, grey']);
	expect(todos(base, [], base)).toEqual([]);
	expect(todos(base, base, [])).toEqual([]);
});
test('the order is that of the window that moved something', () => {
	const [a, b, c] = [task('a', 'a'), task('b', 'b'), task('c', 'c')];
	expect(todos([a, b], [b, a], [a, b, c]).map(({ id }) => id)).toEqual(['b', 'a', 'c']);
	expect(todos([a, b], [a, b, c], [b, a]).map(({ id }) => id)).toEqual(['b', 'a', 'c']);
});
test('a day of the Journal keeps the words of both, also when both windows began it', () => {
	const both = (base: DiaryEntry[], mine: DiaryEntry[], theirs: DiaryEntry[]) => mergePlanner(all({ diaryEntries: base }), all({ diaryEntries: mine }), all({ diaryEntries: theirs })).diaryEntries;
	expect(both([day('a', 'Rain')], [day('a', 'Rain, then sun')], [day('a', 'Rain. The tiles came.')])[0].content).toBe('Rain. The tiles came.\n\nRain, then sun');
	const fresh = both([], [day('m', 'The tiles came', { images: ['x'] })], [day('t', 'Rain all day', { images: ['y'], tags: ['weather'] })]);
	expect(fresh).toHaveLength(1);
	expect(fresh[0]).toMatchObject({ id: 't', content: 'Rain all day\n\nThe tiles came', images: ['y', 'x'], tags: ['weather'] });
	// Two entries of one day that were there before are nobody's conflict.
	const old = [day('a', 'one'), day('b', 'two')];
	expect(both(old, old, [...old, day('c', 'three')])).toHaveLength(3);
});
test('a description written in both windows keeps the words of both, and a list what each added', () => {
	const sign = (name: string, at: number) => ({ by: name, name, at });
	const base = [task('a', 'Tiles', { tags: ['old', 'grey'] })];
	const mine = [task('a', 'Tiles', { description: 'Two boxes more', tags: ['grey', 'mine'], signatures: [sign('Ben', 5)] })];
	const theirs = [task('a', 'Tiles', { description: 'Ask about the edge', tags: ['old', 'grey', 'theirs'], signatures: [sign('Ben', 3), sign('Mia', 4)] })];
	expect(todos(base, mine, theirs)[0]).toMatchObject({ description: 'Ask about the edge\n\nTwo boxes more', tags: ['grey', 'theirs', 'mine'], signatures: [sign('Ben', 3), sign('Mia', 4)] });
});
test('a thing put together of two is newer than either, so an open form notices', () => {
	const merged = mergePlanner(all({ diaryEntries: [day('a', 'Rain')] }), all({ diaryEntries: [day('a', 'Sun', { updatedAt: 5 })] }), all({ diaryEntries: [day('a', 'Snow', { updatedAt: 9 })] }));
	expect(merged.diaryEntries[0].updatedAt).toBe(10);
});
test('start and end of an event, and a status with its time, are one thing', () => {
	const event = (more: object) => ({ id: 'e', title: 'Trip', startDate: 5, endDate: 6, allDay: true, createdBy: '1', ...more });
	const events = (mine: object, theirs: object) => mergePlanner(all({ calendarEvents: [event({})] }), all({ calendarEvents: [event(mine)] }), all({ calendarEvents: [event(theirs)] })).calendarEvents[0];
	expect(events({ endDate: 8 }, { startDate: 20, endDate: 21, title: 'Long trip' })).toMatchObject({ startDate: 5, endDate: 8, title: 'Long trip' });
	expect(events({ recurring: { frequency: 'daily', interval: 1, endDate: 9 } }, { startDate: 20, endDate: 21 })).toMatchObject({ startDate: 5, endDate: 6 });
	expect(todos([task('a', 'a')], [task('a', 'a', { status: 'in_progress' })], [task('a', 'a', { status: 'done', completedAt: 7 })])[0]).not.toHaveProperty('completedAt');
});
test('a project removed in one window leaves nothing that points nowhere', () => {
	const project = (id: string, parentId?: string) => ({ id, name: id, color: '', createdBy: '1', createdAt: 1, status: 'active' as const, parentId });
	const sprint = (name: string) => ({ id: 's', projectId: 'p', name, startDate: 1, endDate: 2, status: 'planned' as const });
	const edge = { id: 'x', source: 'a', target: 'p', type: 'contains' as const, createdAt: 1, createdBy: '1' };
	const base = all({ projects: [project('p'), project('c', 'p')], todos: [task('a', 'a', { projectId: 'p' })], graphEdges: [edge] });
	const changed = { ...base, todos: [task('a', 'changed', { projectId: 'p' })], projects: [project('p'), { ...project('c', 'p'), name: 'changed' }] };
	const left = mergePlanner(base, changed, { ...base, projects: [], todos: [] });
	expect([left.projects.map(({ name, parentId }) => [name, parentId]), left.todos[0].projectId, left.graphEdges]).toEqual([[['changed', undefined]], undefined, []]);
	// A sprint is nowhere without its project.
	const withSprint = { ...base, sprints: [sprint('one')] };
	const back = mergePlanner(withSprint, { ...withSprint, sprints: [sprint('two')] }, { ...base, projects: [], todos: [], graphEdges: [] });
	expect([back.projects.map(({ id }) => id), back.sprints.map(({ name }) => name)]).toEqual([['p'], ['two']]);
	// Each window put one project under the other.
	const two = all({ projects: [project('p'), project('q')] });
	const circle = mergePlanner(two, all({ projects: [project('p', 'q'), project('q')] }), all({ projects: [project('p'), project('q', 'p')] }));
	expect(circle.projects.filter(({ parentId }) => !parentId)).toHaveLength(1);
});
test('an emptied field does not take what the other window wrote, and what both had is not there twice', () => {
	const sign = (name: string) => ({ by: name, name, at: 1 });
	const base = [task('a', 'Tiles', { description: 'old', signatures: [sign('Ben')] })];
	const theirs = [task('a', 'Tiles', { description: 'old\nthree long lines', signatures: [sign('Ben'), sign('Mia')] })];
	expect(todos(base, [task('a', 'Tiles')], theirs)[0]).toMatchObject({ description: 'three long lines', signatures: [sign('Mia')] });
	expect(todos(base, [task('a', 'Tiles', { description: 'old\nmine', signatures: [sign('Ben')] })], theirs)[0].description).toBe('old\nthree long lines\n\nmine');
});
