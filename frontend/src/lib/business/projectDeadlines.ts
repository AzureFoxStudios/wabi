/**
 * A person's own project cards in My Planner: the open cards with a date and their name on them, from
 * every Project on this server they can open. The date lives on the card alone. These rows are drawn
 * beside the Planner's own tasks and never stored in it (projectCalendar.ProjectTask), and nothing of
 * the Planner goes to a project.
 */
import { derived, readable, writable, type Readable } from 'svelte/store';
import { channels } from '$lib/channelStore';
import { getAuthToken, getStoredDbUserId, onAuthSessionCleared } from '$lib/authSession';
import { watchRoom, type RoomWatch } from '$lib/roomChanges';
import { getServerUrl } from '$lib/serverUrl';
import { personalWorkspace } from './personalWorkspace';
import { myProjectTasks, type ProjectTask } from './projectCalendar';
import { changeCard } from './projectCardApi';
import type { ProjectCard } from './sharedCards';
import { todos } from './store';
import type { Todo } from './types';

/** The server announces each change; this only catches one that was missed. A read brings a whole project. */
const FALLBACK_MS = 10 * 60_000;
const KEY = 'wabi:plannerProjectCards';

let shown = true;
try { shown = localStorage.getItem(KEY) !== '0'; } catch { /* Storage can be disabled. */ }
/** "Show my project cards" in Planner options, kept on this device. */
export const projectCardsShown = writable(shown);
export function toggleProjectCards(): void {
	projectCardsShown.update((on) => {
		try { localStorage.setItem(KEY, on ? '0' : '1'); } catch { /* Session choice still works. */ }
		return !on;
	});
}

/** Puts a card that was just saved in place before the server's announcement of it arrives. */
let place: (card: ProjectCard) => void = () => {};

/** Every project's cards as last read, while anybody listens. One feed for the Calendar and the Tasks panel. */
const mine: Readable<ProjectTask[]> = readable<ProjectTask[]>([], (set) => {
	let server = getServerUrl();
	let account = getStoredDbUserId(server);
	const read = new Map<string, ProjectCard[]>();
	const watches = new Map<string, RoomWatch>();
	let names = new Map<string, string>();
	let stopped = false;

	const sameSession = () => !stopped && server === getServerUrl() && account === getStoredDbUserId(server);
	const publish = () => set(account == null ? [] : [...read].flatMap(([id, cards]) => myProjectTasks(cards, account!, names.get(id) ?? '')));

	async function look(channelId: string): Promise<void> {
		if (!sameSession() || account == null) return;
		// A plain request, as in projectCards.followCardArrivals: `fetchChannel` joins the room first,
		// and opening My Planner must never join anybody to a project.
		const response = await fetch(`${server}/api/projects/${encodeURIComponent(channelId)}/tasks`, { headers: { Authorization: `Bearer ${getAuthToken(server) ?? ''}` } });
		if (!sameSession() || !watches.has(channelId)) return;
		if ([401, 403, 404].includes(response.status)) { if (read.delete(channelId)) publish(); return; }
		if (!response.ok) return;
		const body = await response.json();
		if (!sameSession() || !watches.has(channelId) || !Array.isArray(body.tasks)) return;
		read.set(channelId, body.tasks);
		publish();
	}
	function drop(channelId: string): void {
		watches.get(channelId)?.stop();
		watches.delete(channelId);
		read.delete(channelId);
	}
	function follow(list: readonly { id: string; name: string; type?: string | null }[]): void {
		if (!sameSession()) {
			for (const id of [...watches.keys()]) drop(id);
			server = getServerUrl();
			account = getStoredDbUserId(server);
		}
		const projects = account == null ? [] : list.filter((channel) => channel.type === 'planning' || channel.type === 'lore');
		names = new Map(projects.map((channel) => [channel.id, channel.name]));
		for (const id of [...watches.keys()]) if (!names.has(id)) drop(id);
		for (const { id } of projects) {
			if (watches.has(id)) continue;
			watches.set(id, watchRoom({ kind: 'tasks', channelId: () => id, busy: () => false, look: () => look(id), fallbackMs: FALLBACK_MS }));
			void look(id).catch(() => { /* The watcher looks again. */ });
		}
		publish();
	}
	const stopChannels = channels.subscribe((list) => follow(list));
	const stopAuth = onAuthSessionCleared((origin) => { if (origin === server) { for (const id of [...watches.keys()]) drop(id); publish(); } });
	place = (card) => {
		const cards = read.get(card.channelId);
		if (!cards) return;
		read.set(card.channelId, cards.map((old) => (old.taskId === card.taskId && old.revision <= card.revision ? card : old)));
		publish();
	};
	return () => {
		stopped = true;
		stopChannels();
		stopAuth();
		for (const id of [...watches.keys()]) drop(id);
		place = () => {};
	};
});

/** Nothing in the personal workspace, which belongs to no server, and nothing when switched off. */
export const projectTasks: Readable<ProjectTask[]> = derived([personalWorkspace, projectCardsShown], ([$personal, $shown], set) => {
	if ($personal || !$shown) { set([]); return; }
	return mine.subscribe(set);
}, [] as ProjectTask[]);

/** My Planner's own tasks and the person's project cards, for views that list what is due. */
export const plannerTasks: Readable<Todo[]> = derived([todos, projectTasks], ([$todos, $cards]) => ($cards.length ? [...$todos, ...$cards] : $todos));

export function cardSaved(card: ProjectCard): void {
	place(card);
}

/** Tick a project card off in the Planner. Returns what puts it back. */
export async function finishProjectTask(task: ProjectTask): Promise<() => Promise<void>> {
	const done = await changeCard(task.card, { status: 'done' });
	cardSaved(done);
	return async () => cardSaved(await changeCard(done, { status: task.card.status }));
}
