import { get } from 'svelte/store';
import type { Project } from './types';
import { projects, todos, sprints } from './state';
import { wholeProjects } from './mergePlanner';
import { changeOne, generateId } from './utils';

export function addProject(project: Omit<Project, 'id' | 'createdAt'>): Project {
	const newProject: Project = { ...project, id: generateId(), createdAt: Date.now() };
	// The one it was put under can be gone by now, or be under this one.
	projects.update(p => wholeProjects([...p, newProject]));
	return newProject;
}

export function updateProject(id: string, updates: Partial<Project>, opened?: Project): void {
	projects.update(p => wholeProjects(changeOne(p, id, updates, opened)));
}
/** One that another window removed is there again. */
export function bringBackProject(project: Project): void {
	projects.update(p => p.some(one => one.id === project.id) ? p : wholeProjects([...p, project]));
}
/** A task of a project that is gone by now belongs to none. */
export const knownProject = (id: string | undefined): string | undefined => get(projects).some(project => project.id === id) ? id : undefined;

export function deleteProject(id: string): void {
	const allChildIds = getChildProjectIds(id);
	const idsToDelete = [id, ...allChildIds];
	projects.update(p => p.filter(project => !idsToDelete.includes(project.id)));
	todos.update(t => t.filter(todo => !todo.projectId || !idsToDelete.includes(todo.projectId)));
	sprints.update(s => s.filter(sprint => !idsToDelete.includes(sprint.projectId)));
}

function getChildProjectIds(parentId: string): string[] {
	const found = new Set<string>([parentId]);
	// A set grows while it is walked, and a circle from an older version ends here.
	for (const id of found) for (const child of get(projects)) if (child.parentId === id) found.add(child.id);
	return [...found].slice(1);
}

export function getSubProjects(parentId: string): Project[] {
	return get(projects).filter(p => p.parentId === parentId);
}
