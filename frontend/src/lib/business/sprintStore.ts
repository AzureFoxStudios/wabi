import { get } from 'svelte/store';
import type { Project, Sprint } from './types';
import { sprints } from './state';
import { bringBackProject } from './projectStore';
import { changeOne, generateId } from './utils';

export function addSprint(sprint: Omit<Sprint, 'id'>): Sprint {
	const newSprint: Sprint = { ...sprint, id: generateId() };
	sprints.update(s => [...s, newSprint]);
	return newSprint;
}

/** With `opened` the sprint stays when another window removed it meanwhile. `project` comes back with it: a sprint is nowhere without one. */
export function updateSprint(id: string, updates: Partial<Sprint>, opened?: Sprint, project?: Project): void {
	const next = changeOne(get(sprints), id, updates, opened);
	if (project && next.some(sprint => sprint.id === id)) bringBackProject(project);
	sprints.set(next);
}

export function deleteSprint(id: string): void {
	sprints.update(s => s.filter(sprint => sprint.id !== id));
}
