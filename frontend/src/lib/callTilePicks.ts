/**
 * Keeps what this person did with the pictures of each call (callTileOrder.ts). It stays in this tab, for as long as the
 * call lasts: also when the call is made small, another view opens, the page is loaded again or the line is gone for a
 * while. Whoever leaves begins the next call anew. Every place that shows a call has the same picks, and so does a
 * recording. Nobody else gets to see them.
 */
import { get, writable, type Readable } from 'svelte/store';
import { callSessions } from './callSessionManager';
import { emptyMemory, type TileMemory } from './callTileOrder';

/** So long after a lost line, or after the page was loaded again, it still counts as the same call. */
export const KEPT_MS = 10 * 60_000;

type Saved = TileMemory & { ended?: number };
type Shelf = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function tilePicks(calls: Readable<ReadonlyMap<string, { lifecycle?: string }>>, shelf: Shelf | null, now: () => number = Date.now) {
	const known = writable<ReadonlyMap<string, TileMemory>>(new Map());
	const keyOf = (call: string) => `wabi.call-tiles.${call}`;

	function read(call: string): Saved | null {
		try {
			const saved = JSON.parse(shelf?.getItem(keyOf(call)) ?? 'null') as Saved | null;
			const good = saved && [saved.picked, saved.order, saved.whole].every(Array.isArray) && saved.gone && saved.lit;
			return good && !(saved.ended && now() - saved.ended > KEPT_MS) ? saved : null;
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

	/** The calls that run, and whether the line of each is lost: it is joining once more, or gave up. */
	let running = new Map<string, boolean>();
	const endedNow = (call: string) => { const memory = get(known).get(call) ?? read(call); if (memory) write(call, { ...memory, ended: now() }); };
	const stop = calls.subscribe((all) => {
		for (const [call, lost] of running) if (!all.has(call)) {
			if (lost) endedNow(call); else write(call, null);
			if (get(known).has(call)) known.update((old) => { const left = new Map(old); left.delete(call); return left; });
		}
		// The same call again: from now on it lasts as long as that one does.
		for (const call of all.keys()) if (!running.has(call)) write(call, read(call) && of(call));
		running = new Map([...all].map(([call, { lifecycle }]) => [call, lifecycle === 'reconnecting' || lifecycle === 'failed' || (lifecycle === 'joining' && Boolean(running.get(call)))]));
	});
	return { subscribe: known.subscribe, of, change, left: () => { for (const call of running.keys()) endedNow(call); }, stop };
}

export const callTilePicks = tilePicks(callSessions, typeof sessionStorage === 'undefined' ? null : sessionStorage);
if (typeof window !== 'undefined') window.addEventListener?.('pagehide', callTilePicks.left);
