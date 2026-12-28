/** Plays what just happened to a post, a page or a picture: once, in the way chosen on this device. */
import { get } from 'svelte/store';
import { calm, newsChoice, type NewsStyle } from './choice';
import type { Moves } from './moves/shared';
import type { Change } from './news';
import { Scene } from './scene';

const LOAD: Record<NewsStyle, () => Promise<Moves>> = {
	write: () => import('./moves/write').then((file) => file.write),
	drop: () => import('./moves/drop').then((file) => file.drop),
	flip: () => import('./moves/flip').then((file) => file.flip)
};
const loaded: Partial<Record<NewsStyle, Moves>> = {};

/** Called when a Discussion opens, so the first post does not have to wait for it. */
export async function prepareMoves(): Promise<void> {
	const { style } = get(newsChoice);
	try { loaded[style] ??= await LOAD[style](); } catch { /* Offline: things then simply appear. */ }
}

/** Nothing moves for a person who asked for that, in a tab nobody sees, or before its file is here. */
export function movesNow(): Moves | null {
	if (get(calm) || (typeof document !== 'undefined' && document.hidden)) return null;
	const moves = loaded[get(newsChoice).style];
	if (!moves) void prepareMoves();
	return moves ?? null;
}

const played = new Set<string>();
/** True the first time. A row can be built again while its moment is still due. */
export function firstTime(token: string): boolean {
	if (played.has(token)) return false;
	played.add(token);
	return true;
}

/**
 * One thing plays one moment after the other. What happens meanwhile is one more moment, however
 * often it happened: ten edits do not play ten times.
 */
export function createPlayer(run: (scene: Scene, change: Change, quick: boolean) => Promise<unknown>) {
	let next: Change | null = null;
	let scene: Scene | null = null;
	let stopped = false;
	async function go(): Promise<void> {
		let quick = false;
		while (next && !stopped) {
			const change = next;
			next = null;
			scene = new Scene();
			try { await run(scene, change, quick); } finally { scene.end(); scene = null; }
			quick = true;
		}
	}
	return {
		play(change: Change): void {
			if (stopped || !firstTime(change.token)) return;
			// The first of them knows how it was before all of this.
			next = next ? { ...change, what: [...new Set([...next.what, ...change.what])], before: next.before } : change;
			if (!scene) void go();
		},
		stop(): void {
			stopped = true;
			scene?.end();
		}
	};
}
