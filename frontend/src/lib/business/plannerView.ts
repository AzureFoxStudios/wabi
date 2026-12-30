/**
 * The views of My Planner, and the one request to show a view or to start something new in it that
 * others (the Ctrl K palette, a command in a chat) can send to an open or opening Planner. On its
 * own because it is loaded with every chat, and the board is not.
 */
import { get, writable, type Readable } from 'svelte/store';

/** The four Planner views, in folio/segment order. */
export type PlannerView = 'calendar' | 'board' | 'journal' | 'projects';
export const PLANNER_VIEWS: readonly PlannerView[] = ['calendar', 'board', 'journal', 'projects'];

export function isPlannerView(value: unknown): value is PlannerView {
	return typeof value === 'string' && (PLANNER_VIEWS as readonly string[]).includes(value);
}

/** Legacy saved/deep-linked views: "insights" is part of Projects now. */
export function plannerViewFrom(value: unknown): PlannerView | null {
	if (value === 'insights') return 'projects';
	return isPlannerView(value) ? value : null;
}

// ---------- the "New …" request (palette → Planner) ----------

export interface PlannerNewRequest {
	view: PlannerView;
	seq: number;
	/** Only show the view; nothing new is started. */
	show?: boolean;
}

const newRequest = writable<PlannerNewRequest | null>(null);
let newRequestSeq = 0;

/**
 * Ask My Planner to start a new item in `view` (default: a board task). An open Planner switches
 * to that view and opens its form at once; otherwise the request waits until the Planner mounts.
 * The caller still opens the Planner itself (`openPlannerSurface()`); this only says what to start.
 */
export function requestPlannerNew(view: PlannerView = 'board'): void {
	newRequest.set({ view, seq: ++newRequestSeq });
}

/** Ask My Planner to show `view`, the same way: an open Planner switches, a closed one opens on it. */
export function requestPlannerView(view: PlannerView): void {
	newRequest.set({ view, seq: ++newRequestSeq, show: true });
}

/** The pending request, if any (the Planner consumes it). */
export const plannerNewRequest: Readable<PlannerNewRequest | null> = { subscribe: newRequest.subscribe };

/** Take the pending request once; a newer request is left in place. */
export function takePlannerNewRequest(seq: number): PlannerNewRequest | null {
	const current = get(newRequest);
	if (!current || current.seq !== seq) return null;
	newRequest.set(null);
	return current;
}
