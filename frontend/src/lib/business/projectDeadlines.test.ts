import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';
import { connected, socket } from '../socketConnectionState';
import type { ProjectCard } from './sharedCards';

let account: number | null = 7;
const channels = writable<{ id: string; name: string; type?: string }[]>([]);
const personal = writable(false);
const todos = writable<{ id: string }[]>([{ id: 'own' }]);
const joined: string[] = [];
const saved: Record<string, unknown>[] = [];
mock.module('../authSession', () => ({ getAuthToken: () => 'key', getStoredDbUserId: () => account, onAuthSessionCleared: () => () => {} }));
mock.module('../serverUrl', () => ({ getServerUrl: () => 'https://one.test' }));
mock.module('../channelStore', () => ({ channels }));
mock.module('./personalWorkspace', () => ({ personalWorkspace: personal }));
mock.module('./store', () => ({ todos }));
mock.module('../api/channelAccess', () => ({
	fetchChannel: async (id: string, _url: string, init: { body: string }) => {
		joined.push(id);
		const { expectedRevision, ...fields } = JSON.parse(init.body);
		saved.push({ expectedRevision, ...fields });
		const now = { ...rows[id][0], ...fields, revision: expectedRevision + 1 };
		rows[id] = [now];
		return new Response(JSON.stringify(now));
	}
}));
const { finishProjectTask, plannerTasks, projectCardsShown, projectTasks, toggleProjectCards } = await import('./projectDeadlines');
const { ROOM_CHANGED } = await import('../roomChanges');

const card = (channelId: string, taskId: string, more: Partial<ProjectCard> = {}) => ({
	taskId, channelId, title: taskId, description: 'kept', status: 'todo', priority: 'medium', dueDateMillis: Date.UTC(2026, 11, 30), assigneeUserId: 7,
	createdByUserId: 2, updatedByUserId: 2, createdAtMicros: 1, updatedAtMicros: 1, revision: 1, isArchived: false, ...more
}) as ProjectCard;
let rows: Record<string, ProjectCard[]> = {};
const asked: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string) => {
	const id = String(url).split('/').at(-2)!;
	asked.push(id);
	return rows[id] ? new Response(JSON.stringify({ tasks: rows[id] })) : new Response('{}', { status: 403 });
}) as unknown as typeof fetch;
const settled = (ms = 20) => new Promise((done) => setTimeout(done, ms));
let stop: (() => void)[] = [];
afterEach(() => {
	stop.forEach((end) => end());
	stop = []; rows = {}; account = 7;
	asked.length = joined.length = saved.length = 0;
	channels.set([]); personal.set(false); socket.set(null); connected.set(false); projectCardsShown.set(true);
});
afterAll(() => { globalThis.fetch = realFetch; });
const titles = () => get(projectTasks).map((task) => `${task.projectName}: ${task.title}`);

test('my dated cards of every project I can open, beside my own tasks, without joining a project', async () => {
	rows = { stall: [card('stall', 'Bags'), card('stall', 'Theirs', { assigneeUserId: 8 })], roof: [card('roof', 'Tiles')] };
	channels.set([{ id: 'stall', name: 'Market stall', type: 'planning' }, { id: 'roof', name: 'Roof', type: 'lore' }, { id: 'shut', name: 'Shut', type: 'planning' }, { id: 'chat', name: 'General', type: 'text' }]);
	stop.push(projectTasks.subscribe(() => {}), plannerTasks.subscribe(() => {}));
	await settled();
	expect(titles()).toEqual(['Market stall: Bags', 'Roof: Tiles']);
	expect(get(plannerTasks).map((task) => task.id)).toEqual(['own', 'project-card:stall:Bags', 'project-card:roof:Tiles']);
	expect(get(todos)).toEqual([{ id: 'own' }]);
	expect([joined, asked.sort()]).toEqual([[], ['roof', 'shut', 'stall']]);
});

test('a change in the project shows without opening the Planner again, and a project I lost goes', async () => {
	const handlers = new Set<(payload?: unknown) => void>();
	socket.set({ on: (event: string, fn: () => void) => { if (event === ROOM_CHANGED) handlers.add(fn); }, off: (_: string, fn: () => void) => { handlers.delete(fn); } } as never);
	rows = { stall: [card('stall', 'Bags')] };
	channels.set([{ id: 'stall', name: 'Market stall', type: 'planning' }]);
	stop.push(projectTasks.subscribe(() => {}));
	await settled();
	const say = () => { for (const fn of handlers) fn({ channelId: 'stall', kind: 'tasks' }); };
	const later = Date.UTC(2027, 0, 4);
	rows.stall = [card('stall', 'Bags', { dueDateMillis: later, revision: 2 })];
	say();
	await settled(330);
	expect(get(projectTasks)[0].dueDate).toBe(later);
	delete rows.stall;
	say();
	await settled(330);
	expect(titles()).toEqual([]);
});

test('ticking one off changes the card in its project and nothing else on it; Undo puts it back', async () => {
	rows = { stall: [card('stall', 'Bags', { status: 'in_progress', revision: 4 })] };
	channels.set([{ id: 'stall', name: 'Market stall', type: 'planning' }]);
	stop.push(projectTasks.subscribe(() => {}));
	await settled();
	const undo = await finishProjectTask(get(projectTasks)[0]);
	expect(titles()).toEqual([]);
	expect(saved[0]).toMatchObject({ expectedRevision: 4, status: 'done', title: 'Bags', description: 'kept', dueDateMillis: Date.UTC(2026, 11, 30), assigneeUserId: 7 });
	expect(Object.keys(saved[0])).not.toContain('notes');
	await undo();
	expect(saved[1]).toMatchObject({ expectedRevision: 5, status: 'in_progress' });
	expect(titles()).toEqual(['Market stall: Bags']);
});

test('switched off, in the personal workspace or signed out there are none', async () => {
	rows = { stall: [card('stall', 'Bags')] };
	channels.set([{ id: 'stall', name: 'Market stall', type: 'planning' }]);
	stop.push(projectTasks.subscribe(() => {}));
	await settled();
	toggleProjectCards();
	expect(titles()).toEqual([]);
	toggleProjectCards();
	await settled();
	expect(titles()).toEqual(['Market stall: Bags']);
	personal.set(true);
	expect(titles()).toEqual([]);
	account = null;
	personal.set(false);
	await settled();
	expect(titles()).toEqual([]);
});
