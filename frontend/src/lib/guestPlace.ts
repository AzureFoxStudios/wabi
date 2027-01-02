/**
 * A guest's place: the account they write with. It waits for a while after they leave, and with a
 * password it becomes a member's (keepPlace.ts). What the server says about it comes with `init`.
 */
import { writable } from 'svelte/store';

export interface GuestPlace {
	/** How long it waits for this device after they left. */
	waitsHours: number;
	/** How somebody becomes a member at this moment. */
	joining: 'open' | 'invite' | 'closed';
}

/** Null for members, and with a server that deletes guests as soon as they leave. */
export const guestPlace = writable<GuestPlace | null>(null);
/** The window in which a guest picks a password. */
export const keepPlaceOpen = writable(false);

export function readGuestPlace(said: unknown): GuestPlace | null {
	const { waitsHours, joining } = (said ?? {}) as Record<string, unknown>;
	if (typeof waitsHours !== 'number' || !(waitsHours > 0) || waitsHours > 24 * 366) return null;
	return { waitsHours, joining: joining === 'open' || joining === 'invite' ? joining : 'closed' };
}

/** Until when the place waits if they leave at `now`: the day of the week and the time. */
export function waitsUntil(place: GuestPlace, now: number, locale?: string): string {
	return new Date(now + place.waitsHours * 3_600_000).toLocaleString(locale, { weekday: 'long', hour: 'numeric', minute: '2-digit' });
}

let keeping: Promise<unknown> = Promise.resolve();
/**
 * While a place is being kept, the server ends the guest's sign-in, and that can arrive before the
 * answer with the member's. Whoever wants to act on the end of the sign-in waits for this first.
 */
export const placeIsKept = (): Promise<unknown> => keeping;
export function whileKeeping<T>(work: Promise<T>): Promise<T> {
	keeping = work.catch(() => undefined);
	return work;
}
