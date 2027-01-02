/**
 * Addresses of one's own notes and of what is in My Planner: `/c/?ref=note:<id>`.
 *
 * They are kept in this browser, for this account, and nowhere else, so such an address opens only
 * here. It is there for a new tab and never offered as a link to copy. Whoever opens one that names
 * nothing of theirs reads one sentence, whether there is such a thing somewhere or not.
 */
import { get, type Readable } from 'svelte/store';
import { _ } from '$lib/i18n';
import { toast } from '$lib/toast';
import type { OwnKind } from '$lib/pendingNav';

const PATIENCE = 10_000;

/** What the store says once it is ready; null when that takes too long. */
function settled<T, Ready>(store: Readable<T>, ready: (value: T) => Ready | null | undefined | false): Promise<Ready | null> {
	return new Promise((resolve) => {
		let stop = () => {}, over = false;
		const end = (value: Ready | null) => { if (over) return; over = true; clearTimeout(timer); queueMicrotask(() => stop()); resolve(value); };
		const timer = setTimeout(() => end(null), PATIENCE);
		stop = store.subscribe((value) => { const found = ready(value); if (found) end(found); });
	});
}

export async function openOwnThing(what: OwnKind, id: string): Promise<void> {
	let there = false;
	try {
		there = what === 'note' ? await openNote(id) : await openPlannerThing(what, id);
	} catch (error) {
		console.warn('[own things] could not look', error);
	}
	if (!there) toast(get(_)('messages.jump.nothing_here'));
}

async function openNote(noteId: string): Promise<boolean> {
	const [{ notebookOwner }, { LocalNotebook }, { openNotesSurface }] = await Promise.all([import('$lib/notes/scope'), import('$lib/notes/db'), import('$lib/notesWorkspace')]);
	const owner = await settled(notebookOwner, (state) => state.owner);
	if (!owner || !(await new LocalNotebook(owner).get(noteId))) return false;
	openNotesSurface({ scopeId: owner.scopeId, noteId });
	return true;
}

async function openPlannerThing(what: Exclude<OwnKind, 'note'>, id: string): Promise<boolean> {
	const [{ plannerStorage, reloadFromStorage }, state, { requestPlannerOpen }, { openPlannerSurface }] = await Promise.all([
		import('$lib/business/deviceStorage'), import('$lib/business/state'), import('$lib/business/plannerBoard'), import('$lib/plannerWorkspace')
	]);
	reloadFromStorage();
	if (!(await settled(plannerStorage, (storage) => storage.loaded))) return false;
	if (what === 'task' && !get(state.todos).some((todo) => todo.id === id)) return false;
	if (what === 'event' && !get(state.calendarEvents).some((event) => event.id === id)) return false;
	if (what === 'project' && !get(state.projects).some((project) => project.id === id)) return false;
	if (what === 'journal' && !get(state.diaryEntries).some((entry) => entry.id === id)) return false;
	requestPlannerOpen(what, id);
	openPlannerSurface();
	return true;
}
