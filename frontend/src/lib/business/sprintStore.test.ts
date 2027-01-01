import { beforeEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { bringBackProject } from './projectStore';
import { updateSprint } from './sprintStore';
import { projects, sprints } from './state';
import type { Project, Sprint } from './types';
import { hydratePlanner } from './writeGate';

const kitchen = { id: 'p', name: 'Kitchen', createdAt: 1 } as unknown as Project;
const first = { id: 's', projectId: 'p', name: 'First week', status: 'planned' } as unknown as Sprint;
/** Another window removed the project, and its sprint with it. */
beforeEach(() => hydratePlanner(() => { projects.set([]); sprints.set([]); }));

test('a sprint somebody wrote in comes back with its project', () => {
	hydratePlanner(() => updateSprint('s', { name: 'Week one' }, first, kitchen));
	expect(get(sprints).map(({ name }) => name)).toEqual(['Week one']);
	expect(get(projects).map(({ id }) => id)).toEqual(['p']);
});
test('a form nobody wrote in brings neither back', () => {
	hydratePlanner(() => updateSprint('s', {}, first, kitchen));
	expect([get(sprints), get(projects)]).toEqual([[], []]);
});
test('a project comes back once', () => {
	hydratePlanner(() => { bringBackProject(kitchen); bringBackProject(kitchen); });
	expect(get(projects).length).toBe(1);
});
