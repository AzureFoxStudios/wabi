import { writable } from 'svelte/store';
import { browser } from '$app/environment';
import { notebookOwner } from '../notes/scope';
import { isPersonalWorkspace, personalPlannerOwner, personalWorkspace } from './personalWorkspace';
import { plannerPersistence, type PlannerPersistence } from './persistence';
import { PlannerSession, type PlannerOwner } from './session';
import { getBusinessDataSnapshot, applyBusinessDataSnapshot } from './snapshot';
import { hydratePlanner, setPlannerAdmission } from './writeGate';
import { setPersistFlush, isPersistSuppressed } from './persistGate';
import * as state from './state';
import type { BusinessDataSnapshot } from './types';
import { mainHidden } from '../windowing/panelPages';

export const plannerStorage = writable({ epoch: 0, loaded: false, dirty: false, error: null as string | null, legacy: false, recoveryCount: 0 });
let owner: PlannerOwner | null = null;
let session: PlannerSession | null = null;
let epoch = 0;
let applying = false;
let started = false;
let activePersonal = false;
let stopOwner: (() => void) | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
const retained = new Map<string, PlannerSession>();
const empty = (): BusinessDataSnapshot => ({ todos: [], calendarEvents: [], diaryEntries: [], projects: [], sprints: [],
	kanbanColumns: structuredClone(state.DEFAULT_KANBAN_COLUMNS), resources: [], tags: [], graphEdges: [] });
function publish() {
	plannerStorage.update(s => ({ ...s, epoch, loaded: !!session, dirty: session?.dirty ?? false, error: session?.error ?? s.error }));
}
function apply(data: BusinessDataSnapshot) {
	applying = true;
	try { hydratePlanner(() => applyBusinessDataSnapshot(structuredClone(data))); }
	finally { applying = false; }
}
/** Tells the other tabs of this browser that the Planner was saved. */
const news = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('wabi:planner:saved:v1');
const saving: PlannerPersistence = {
	read: (scope) => plannerPersistence.read(scope),
	drafts: (scope) => plannerPersistence.drafts(scope),
	async write(scope, revision, data, draftId) {
		const next = await plannerPersistence.write(scope, revision, data, draftId);
		news?.postMessage({ scope });
		return next;
	}
};
/** Somebody writes, or a form holds a copy of something here: saving that would put the old words over the new ones. */
const busy = () => !!document.activeElement?.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')
	|| !!document.querySelector('[aria-modal="true"], dialog[open], [data-holds-planner]');
let behind = false, later: ReturnType<typeof setTimeout> | null = null;
/**
 * Another tab saved: take that over as soon as nobody is busy here and nothing waits to be saved. What
 * is saved here first is put together with it (mergePlanner.ts).
 */
async function catchUp(): Promise<void> {
	if (later) { clearTimeout(later); later = null; }
	const captured = session, ticket = epoch;
	if (!behind || !captured || captured.error) { behind = false; return; }
	const wait = () => { behind = true; later ??= setTimeout(() => { later = null; void catchUp(); }, 1000); };
	if (captured.dirty || busy()) return wait();
	behind = false;
	const record = await plannerPersistence.read(captured.scope).catch(() => null);
	if (!record || session !== captured || epoch !== ticket || !owner?.isCurrent() || record.revision <= captured.revision) return;
	if (busy() || !captured.adopt(record)) return wait();
	apply(captured.data);
	publish();
}
/** What another tab saved, also while a form is open: for one that compares before it saves. */
export async function latestPlanner(): Promise<void> {
	const captured = session, ticket = epoch;
	if (!captured || !(await captured.flush())) return;
	const record = await plannerPersistence.read(captured.scope).catch(() => null);
	if (!record || session !== captured || epoch !== ticket || !owner?.isCurrent() || !captured.adopt(record)) return;
	apply(captured.data);
	publish();
}
function lookAgain(): void { behind = true; void catchUp(); }
/** Shows what two windows changed at the same time, unless this account is not the one on screen any more. */
const joinedHere = (scope: string) => (data: BusinessDataSnapshot): void => { if (session?.scope === scope && owner?.isCurrent()) apply(data); };
function changed() {
	if (applying || isPersistSuppressed() || !session || !owner?.isCurrent()) return;
	session.edit(getBusinessDataSnapshot());
	if (timer) clearTimeout(timer);
	timer = setTimeout(() => { timer = null; void flushBusinessStorage(); }, 250);
}
export function capturePlannerSession(): { session: PlannerSession; isCurrent(): boolean } {
	const captured = session, capturedOwner = owner, ticket = epoch;
	if (!captured || !capturedOwner?.isCurrent()) throw new Error('Wait for your Planner account to load.');
	return { session: captured, isCurrent: () => epoch === ticket && session === captured && capturedOwner.isCurrent() };
}
export async function flushBusinessStorage(): Promise<boolean> {
	if (timer) { clearTimeout(timer); timer = null; }
	const captured = session;
	return captured ? captured.flush() : false;
}
async function switchOwner(next: PlannerOwner | null) {
	const ticket = ++epoch;
	if (timer) { clearTimeout(timer); timer = null; }
	const previous = session;
	if (previous?.dirty) void previous.flush(); // Captured data stays in its original account.
	owner = next; session = null;
	apply(empty());
	state.selectedProjectId.set(null); state.todoFilters.set({});
	plannerStorage.set({ epoch, loaded: false, dirty: false, error: next ? null : 'Sign in or join as a guest to open your Planner.', legacy: false, recoveryCount: 0 });
	if (!next) return;
	try {
		const scope = next.scopeId.replace(/^notebook:/, 'planner:');
		const existing = retained.get(scope);
		// What still waits to be saved is newer than the device. It stays so when that save ends while this one looks.
		const waiting = existing?.dirty ? existing : null;
		const record = waiting ? null : await plannerPersistence.read(scope);
		const drafts = await plannerPersistence.drafts(scope).catch(error => {
			if (waiting) return [];
			throw error;
		});
		if (ticket !== epoch || !next.isCurrent()) return;
		session = waiting ?? new PlannerSession(scope, record?.data ?? empty(), record?.revision ?? 0, saving, publish, joinedHere(scope));
		retained.set(scope, session);
		apply(session.data);
		let legacy = false;
		try { legacy = localStorage.getItem('business_data') !== null; } catch { /* New storage does not depend on localStorage. */ }
		plannerStorage.set({ epoch, loaded: true, dirty: session.dirty, error: session.error, legacy, recoveryCount: drafts.length });
	} catch (error) {
		if (ticket === epoch) plannerStorage.update(s => ({ ...s, error: error instanceof Error ? error.message : 'Planner storage is unavailable. Retry to open it.' }));
	}
}
export function reloadFromStorage(): void {
	if (!browser) return;
	if (started) {
		if (activePersonal !== isPersonalWorkspace()) connectOwner();
		else if (!session && owner) void switchOwner(owner);
		return;
	}
	started = true;
	setPlannerAdmission(() => !!session && !!owner?.isCurrent());
	const collections = [state.todos, state.calendarEvents, state.diaryEntries, state.projects, state.sprints,
		state.kanbanColumns, state.resources, state.tags, state.graphEdges];
	for (const collection of collections) collection.subscribe(changed);
	setPersistFlush(changed);
	connectOwner();
	window.addEventListener('pagehide', () => { void flushBusinessStorage(); });
	document.addEventListener('visibilitychange', () => { void (mainHidden() ? flushBusinessStorage() : !activePersonal && lookAgain()); });
	news?.addEventListener('message', (event) => { if (event.data?.scope === session?.scope) lookAgain(); });
	window.addEventListener('beforeunload', event => {
		if ([...retained.values()].some(s => s.dirty)) { event.preventDefault(); event.returnValue = ''; }
	});
}
function connectOwner(): void {
	stopOwner?.(); stopOwner = null;
	activePersonal = isPersonalWorkspace(); personalWorkspace.set(activePersonal);
	if (activePersonal) {
		try { void switchOwner(personalPlannerOwner()); }
		catch (error) {
			void switchOwner(null);
			plannerStorage.update(s => ({ ...s, error: error instanceof Error ? error.message : 'Personal storage is unavailable.' }));
		}
	} else {
		stopOwner = notebookOwner.subscribe(({ owner: next }) => {
			void switchOwner(next ? { scopeId: next.scopeId, isCurrent: () => !isPersonalWorkspace() && next.isCurrent() } : null);
		});
	}
}
export function downloadPlannerData(data: unknown, name = 'wabi-planner-backup'): void {
	const bytes = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
	const url = URL.createObjectURL(new Blob([bytes], { type: 'application/json' }));
	const a = document.createElement('a'); a.href = url; a.download = `${name}.json`; a.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function downloadLegacyPlanner(): void {
	const raw = localStorage.getItem('business_data');
	if (raw === null) throw new Error('No older Planner data was found.');
	downloadPlannerData(raw, 'wabi-planner-unassigned-original');
}
export async function downloadPlannerRecovery(): Promise<void> {
	const captured = capturePlannerSession();
	const drafts = await plannerPersistence.drafts(captured.session.scope);
	if (!captured.isCurrent()) throw new Error('Your Planner account changed.');
	downloadPlannerData({ format: 'wabi-planner-recovery', drafts, currentDraft: captured.session.data }, 'wabi-planner-recovery');
}
/** User explicitly keeps a downloadable draft before replacing the active view. */
export async function keepDraftAndReload(): Promise<void> {
	const captured = capturePlannerSession();
	downloadPlannerData({ ...captured.session.data, version: '1.0', sourceScope: captured.session.scope }, 'wabi-planner-unsaved-draft');
	const record = await plannerPersistence.read(captured.session.scope);
	if (!captured.isCurrent()) return;
	// Download is explicit; conflicts also have independent durable recovery copies.
	retained.delete(captured.session.scope);
	session = new PlannerSession(captured.session.scope, record?.data ?? empty(), record?.revision ?? 0, saving, publish, joinedHere(captured.session.scope));
	retained.set(session.scope, session); apply(session.data);
	plannerStorage.update(s => ({ ...s, error: null })); publish();
}
