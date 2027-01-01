/**
 * Two windows changed the Planner at the same time. Both started from `base`. What only one of them
 * changed is taken from that one, thing by thing and field by field. Where both changed the same
 * field, the window that saves now counts, but a longer text and a list keep what each of them wrote,
 * without what either took out. An emptied one is a text without words.
 */
import { mergeText } from './bothTexts';
import { TOGETHER } from './changedFields';
import type { BusinessDataSnapshot, CalendarEvent, DiaryEntry, Project } from './types';

type Thing = { id: string; updatedAt?: number };
const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);
const byId = <T extends Thing>(list: T[]): Map<string, T> => new Map(list.map((one) => [one.id, one]));

const TEXTS = new Set(['description', 'content']);
/** The same person signs once, whenever that was. */
const nameOf = (item: unknown): string => {
	const signed = item as { by?: string; name?: string } | null;
	return signed && typeof signed === 'object' && signed.by !== undefined ? JSON.stringify([signed.by, signed.name]) : JSON.stringify(item);
};
/** What either window added to a list, without what either one took out. */
function mergeItems(from: unknown[], here: unknown[], there: unknown[]): unknown[] {
	const [was, mine, theirs] = [from, here, there].map((list) => new Set(list.map(nameOf)));
	return [...there.filter((item) => mine.has(nameOf(item)) || !was.has(nameOf(item))), ...here.filter((item) => !theirs.has(nameOf(item)) && !was.has(nameOf(item)))];
}

/** One thing that both windows still have. */
export function mergeThing<T extends Thing>(base: T | undefined, mine: T, theirs: T): T {
	if (same(mine, theirs) || (base && same(mine, base))) return theirs;
	if (base && same(theirs, base)) return mine;
	const [from, here, there] = [base ?? {}, mine, theirs] as Record<string, unknown>[];
	const merged: Record<string, unknown> = {};
	for (const key of new Set([...Object.keys(there), ...Object.keys(here)])) {
		const changedHere = (one: string) => !same(here[one], from[one]);
		let value = (TOGETHER.find((keys) => keys.includes(key)) ?? [key]).some(changedHere) ? here[key] : there[key];
		if (changedHere(key) && !same(there[key], from[key]) && !same(there[key], here[key])) {
			const list = (one: unknown): unknown[] => (Array.isArray(one) ? one : []), text = (one: unknown): string => (typeof one === 'string' ? one : '');
			if (TEXTS.has(key)) value = mergeText(text(from[key]), text(there[key]), text(here[key]));
			if (Array.isArray(here[key]) || Array.isArray(there[key])) value = mergeItems(list(from[key]), list(here[key]), list(there[key]));
		}
		if (value !== undefined) merged[key] = value;
	}
	// An event that would end, or stop repeating, before it begins is on no day at all. Then the window that saves now says when.
	const { recurring, startDate } = merged as Partial<CalendarEvent>;
	if (recurring?.endDate !== undefined && startDate !== undefined && recurring.endDate < startDate) for (const key of ['startDate', 'endDate', 'allDay', 'recurring']) merged[key] = here[key];
	// Neither window has seen this one: a form that was opened on theirs has to notice.
	if (mine.updatedAt !== undefined || theirs.updatedAt !== undefined) merged.updatedAt = Math.max(mine.updatedAt ?? 0, theirs.updatedAt ?? 0) + 1;
	return merged as T;
}

function mergeList<T extends Thing>(base: T[], mine: T[], theirs: T[]): T[] {
	const [was, here, there] = [byId(base), byId(mine), byId(theirs)];
	const kept = new Map<string, T>();
	for (const thing of theirs) {
		const own = here.get(thing.id), before = was.get(thing.id);
		if (own) kept.set(thing.id, mergeThing(before, own, thing));
		// Removed here. It stays away unless the other window has worked on it since.
		else if (!before || !same(thing, before)) kept.set(thing.id, thing);
	}
	for (const thing of mine) {
		if (there.has(thing.id)) continue;
		const before = was.get(thing.id);
		if (!before || !same(thing, before)) kept.set(thing.id, thing);
	}
	// The order is that of the window that moved something; what the other one added comes behind.
	const ids = (list: T[], known: Map<string, T>) => list.map(({ id }) => id).filter((id) => known.has(id));
	const moved = !same(ids(mine, was), ids(base, here));
	const first = moved ? [mine, theirs] : [theirs, mine];
	return [...new Set(first.flatMap((list) => list.map(({ id }) => id)))].flatMap((id) => kept.get(id) ?? []);
}

const dayOf = (entry: DiaryEntry): string => new Date(entry.date).toDateString();
/** A day that both windows began is one entry, not two of which only the first is ever shown. */
function oneEntryADay(base: DiaryEntry[], mine: DiaryEntry[], merged: DiaryEntry[]): DiaryEntry[] {
	const was = byId(base), here = byId(mine);
	const fresh = merged.filter((entry) => !was.has(entry.id));
	const gone = new Set<string>();
	const joined = new Map<string, DiaryEntry>();
	for (const own of fresh.filter((entry) => here.has(entry.id))) {
		const other = fresh.find((entry) => !here.has(entry.id) && dayOf(entry) === dayOf(own));
		if (!other) continue;
		joined.set(other.id, { ...mergeThing(undefined, own, joined.get(other.id) ?? other), id: other.id });
		gone.add(own.id);
	}
	return merged.filter((entry) => !gone.has(entry.id)).map((entry) => joined.get(entry.id) ?? entry);
}

export function mergePlanner(base: BusinessDataSnapshot, mine: BusinessDataSnapshot, theirs: BusinessDataSnapshot): BusinessDataSnapshot {
	const merged = {} as Record<string, unknown>;
	for (const key of Object.keys({ ...theirs, ...mine }) as (keyof BusinessDataSnapshot)[]) {
		merged[key] = mergeList((base[key] ?? []) as Thing[], (mine[key] ?? []) as Thing[], (theirs[key] ?? []) as Thing[]);
	}
	const all = merged as unknown as BusinessDataSnapshot;
	return wholeAgain({ ...all, diaryEntries: oneEntryADay(base.diaryEntries, mine.diaryEntries, all.diaryEntries) }, [theirs, mine, base]);
}

const idsOf = (data: BusinessDataSnapshot): Set<string> =>
	new Set([data.todos, data.projects, data.sprints, data.diaryEntries, data.resources, data.tags].flatMap((list) => (list ?? []).map(({ id }) => id)));
/** A project under one that is gone stands by itself. Two that were put under each other, one in each window: the circle is cut. */
export function wholeProjects(list: Project[]): Project[] {
	const projects = new Map(list.map((project) => [project.id, project]));
	for (const project of list) {
		const above = new Set([project.id]);
		let parent: Project | undefined = project;
		while (parent?.parentId && !above.has(parent.parentId)) { above.add(parent.parentId); parent = projects.get(parent.parentId); }
		if (project.parentId && (!projects.has(project.parentId) || parent?.parentId === project.id)) projects.set(project.id, { ...project, parentId: undefined });
	}
	return [...projects.values()];
}
/**
 * One window deleted a project and the other one worked on something in it. A sprint is nowhere without
 * its project, so that comes back with it. A task or a sub-project goes on without.
 */
function wholeAgain(data: BusinessDataSnapshot, before: BusinessDataSnapshot[]): BusinessDataSnapshot {
	const projects = new Map(data.projects.map((project) => [project.id, project]));
	for (const { projectId } of data.sprints) {
		const gone = projects.has(projectId) ? undefined : before.flatMap((one) => one.projects).find(({ id }) => id === projectId);
		if (gone) projects.set(projectId, gone);
	}
	const whole = {
		...data, projects: wholeProjects([...projects.values()]),
		todos: data.todos.map((todo) => (todo.projectId && !projects.has(todo.projectId) ? { ...todo, projectId: undefined } : todo))
	};
	const [here, known] = [idsOf(whole), new Set(before.flatMap((one) => [...idsOf(one)]))];
	const lost = (id: string) => known.has(id) && !here.has(id);
	return { ...whole, graphEdges: data.graphEdges.filter(({ source, target }) => !lost(source) && !lost(target)) };
}
