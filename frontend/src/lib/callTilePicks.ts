/**
 * Keeps what this person did with the pictures of each call (callTileOrder.ts). It stays in this tab, for as long as the
 * call lasts: also when the call is made small, another view opens, the page is loaded again or the line is gone for a
 * while. Whoever leaves begins the next call anew, also while the line is gone. Every place that shows a call has the
 * same picks, and so does a recording. Nobody else gets to see them, not even another account in this tab.
 */
import { get, writable, type Readable } from 'svelte/store';
import { callAccountId } from './callIdentity';
import { callSessions } from './callSessionManager';
import { emptyMemory, type TileMemory } from './callTileOrder';
import { resolveServerUrl } from './serverUrl';

/** So long after a lost line, or after the page was loaded again, it still counts as the same call. */
export const KEPT_MS = 10 * 60_000;

type Saved = TileMemory & { ended?: number };
type Shelf = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** `whose`: the server and the account. Two servers can have calls with the same id, and the app keeps one tab for all of them. */
export function tilePicks(calls: Readable<ReadonlyMap<string, { lifecycle?: string }>>, shelf: Shelf | null, whose: () => string, now: () => number = Date.now) {
	const known = writable<ReadonlyMap<string, TileMemory>>(new Map());
	/** The calls that run: where each is kept, also once this person is signed out, and whether the app gave it up. */
	let running = new Map<string, { key: string; lost: boolean }>();
	const keyOf = (call: string) => running.get(call)?.key ?? `wabi.call-tiles:${whose()}:${call}`;

	function read(call: string): Saved | null {
		try {
			const saved = JSON.parse(shelf?.getItem(keyOf(call)) ?? 'null') as Saved | null;
			const good = saved && [saved.picked, saved.order, saved.whole].every(Array.isArray) && saved.gone && saved.lit;
			const since = saved?.ended === undefined ? 0 : now() - saved.ended; // less than nothing: the clock was set back
			return good && since >= 0 && since <= KEPT_MS ? saved : null;
		} catch { return null; }
	}
	function write(call: string, memory: Saved | null): void {
		if (!call) return;
		// A browser that keeps nothing only forgets it with the page.
		try { if (memory) shelf?.setItem(keyOf(call), JSON.stringify(memory)); else shelf?.removeItem(keyOf(call)); } catch { /* nothing to do */ }
	}
	function of(call: string, all = get(known)): TileMemory {
		const had = all.get(call);
		if (had) return had;
		const { ended: _ended, ...saved } = { ...emptyMemory(), ...read(call) } as Saved;
		return saved;
	}
	function change(call: string, how: (memory: TileMemory) => TileMemory): void {
		const before = get(known).get(call), next = how(before ?? of(call));
		if (next === before) return;
		known.set(new Map(get(known)).set(call, next));
		write(call, next);
	}

	const endedNow = (call: string) => { const memory = get(known).get(call) ?? read(call); if (memory) write(call, { ...memory, ended: now() }); };
	const stop = calls.subscribe((all) => {
		for (const [call, { lost }] of running) if (!all.has(call)) {
			if (lost) endedNow(call); else write(call, null);
			if (get(known).has(call)) known.update((old) => { const left = new Map(old); left.delete(call); return left; });
		}
		// The same call again: from now on it lasts as long as that one does.
		for (const call of all.keys()) if (!running.has(call)) write(call, read(call) && of(call));
		// Only the app itself says "failed", when it stops trying. Whoever leaves before that has left.
		running = new Map([...all].map(([call, { lifecycle }]) => [call, { key: keyOf(call), lost: lifecycle === 'failed' }]));
	});
	return { subscribe: known.subscribe, of, change, left: () => { for (const call of running.keys()) endedNow(call); }, stop };
}

export const callTilePicks = tilePicks(callSessions, typeof sessionStorage === 'undefined' ? null : sessionStorage, () => `${resolveServerUrl().url}|${callAccountId()}`);
if (typeof window !== 'undefined') window.addEventListener?.('pagehide', callTilePicks.left);
