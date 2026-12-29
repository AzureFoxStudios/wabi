/**
 * "This server goes down for an update at 14:00, back by 14:05."
 *
 * The server says it over the open connection (`init` and `server-downtime`) and forgets it when it
 * starts again; the next `init` then takes it away here. In between, a lost connection is the update
 * and not trouble. At `backBy` it ends by itself: a server that is not back by then is trouble.
 */
import { get, readonly, writable } from 'svelte/store';

/** Milliseconds, by the clock of this device. */
export interface Downtime {
	startsAt: number;
	/** A full minute. */
	backBy: number;
}

const MINUTE = 60_000;
/** The connection may go a moment before the time, never much. */
const EARLY = 10_000;

export function readDowntime(said: unknown, here = Date.now()): Downtime | null {
	const { startsAt, backBy, now } = (said ?? {}) as Record<string, unknown>;
	if (![startsAt, backBy, now].every(Number.isFinite)) return null;
	// How far this device's clock is ahead of the server's.
	const ahead = here - (now as number);
	const notice = { startsAt: (startsAt as number) + ahead, backBy: (backBy as number) + Math.round(ahead / MINUTE) * MINUTE };
	return notice.backBy > here ? notice : null;
}

const standing = writable<Downtime | null>(null);
export const downtime = readonly(standing);

let ending: ReturnType<typeof setTimeout> | undefined;

/** What the server said, or nothing: another server, another account. */
export function setDowntime(said: unknown): void {
	clearTimeout(ending);
	const notice = readDowntime(said);
	standing.set(notice);
	if (notice) ending = setTimeout(() => standing.set(null), notice.backBy - Date.now());
}

/** Whether a server that does not answer now is away for the update it announced. */
export function awayForUpdate(now = Date.now()): boolean {
	const notice = get(standing);
	return notice !== null && now >= notice.startsAt - EARLY && now < notice.backBy;
}

export const clockTime = (at: number): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
