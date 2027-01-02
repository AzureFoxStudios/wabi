/**
 * The server closes to guests and gives them notice first ("guest-access-closing"): when they are
 * signed out, and whether they can become a member instead. No usable time means there is no
 * notice, or the server took it back because guests are welcome again.
 */
import { writable } from 'svelte/store';

export type GuestClosing = { signOutAt: number; nextStep: string; registration: 'open' | 'invite' | 'closed' };

export function readGuestClosing(payload: unknown): GuestClosing | null {
	const value = (payload && typeof payload === 'object' ? payload : {}) as { signOutAt?: unknown; registration?: unknown };
	const signOutAt = typeof value.signOutAt === 'string' ? Date.parse(value.signOutAt) : NaN;
	if (!Number.isFinite(signOutAt)) return null;
	const registration = value.registration === 'open' || value.registration === 'invite' ? value.registration : 'closed';
	return { signOutAt, nextStep: `guest_closing.next_${registration}`, registration };
}

/** The notice that holds right now, for everything that tells a guest about their place. */
export const closingToGuests = writable<GuestClosing | null>(null);
