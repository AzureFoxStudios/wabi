/**
 * The one part of the upload animation that every visitor has: it remembers what an upload is
 * doing and fetches the rest (views.ts) when somebody has files to send.
 *
 * Nothing here is ever waited for. Each call returns at once, so an upload and its message take
 * exactly as long as without it, and if the rest cannot be fetched the plain bar is all there is.
 */
import { writable, type Readable } from 'svelte/store';
import { storedArrival } from './choice';
import type { PictureKind } from './kinds';

type Views = typeof import('./views');

export interface ArrivalState {
	/** idle: nothing to show. landing: the message is on its way and the pictures finish on their own copies. */
	stage: 'idle' | 'sending' | 'stopping' | 'landing';
	/** A new number for every upload. */
	id: number;
	kind: PictureKind;
	files: readonly File[];
	/** Percent of all files sent, not rounded. */
	overall: number;
	/** Null until it was fetched, and when that failed. */
	views: Views | null;
	/** While landing: how high the composer's block was, so that it stays so until the row folds. */
	height: number;
}

export interface ArrivalRun extends Readable<ArrivalState> {
	/** Files were chosen: have the pictures ready for when they are sent. */
	warm(): void;
	start(files: readonly File[]): void;
	progress(overall: number): void;
	stopping(): void;
	/** The message was handed over. Only now may a picture look finished. */
	accept(height: number): void;
	/** The upload is over: whatever was not accepted is gone at once. */
	over(): void;
	/** Everything is gone at once. */
	drop(): void;
}

let fetched: Views | null = null;
let fetching: Promise<Views | null> | null = null;
function fetchViews(): Promise<Views | null> {
	if (fetching) return fetching;
	// An animation that is missing is not a screen that is missing: no error notice (failedScreenLoad.ts).
	const quiet = (event: Event) => event.stopImmediatePropagation();
	globalThis.addEventListener?.('vite:preloadError', quiet, true);
	fetching = import('./views')
		.then((views) => (fetched = views), () => { fetching = null; return null; })
		.finally(() => globalThis.removeEventListener?.('vite:preloadError', quiet, true));
	return fetching;
}

let uploads = 0;
const IDLE: ArrivalState = { stage: 'idle', id: 0, kind: 'flood', files: [], overall: 0, views: null, height: 0 };

export function createArrivalRun(load: () => Promise<Views | null> = fetchViews): ArrivalRun {
	let state = IDLE;
	const { subscribe, set } = writable(state);
	const change = (next: Partial<ArrivalState>) => set((state = { ...state, ...next }));
	const drop = () => { if (state !== IDLE) set((state = IDLE)); };
	return {
		subscribe,
		warm() { if (storedArrival() !== 'plain') void load(); },
		start(files) {
			const kind = storedArrival();
			if (kind === 'plain') { drop(); return; }
			const id = ++uploads;
			change({ stage: 'sending', id, kind, files, overall: 0, views: fetched });
			if (!fetched) void load().then((views) => { if (state.id === id && state.stage === 'sending') change({ views }); });
		},
		progress(overall) { if (state.stage === 'sending') change({ overall }); },
		stopping() { if (state.stage === 'sending') change({ stage: 'stopping' }); },
		accept(height) { if (state.stage === 'sending' && state.views) change({ stage: 'landing', overall: 100, height }); else drop(); },
		over() { if (state.stage !== 'landing') drop(); },
		drop
	};
}
