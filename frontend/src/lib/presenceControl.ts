/**
 * presenceControl.ts — client side of self-selected presence.
 *
 * Owns the four-state picker (Online / Away / Do not disturb / Invisible): persistence
 * in localStorage, optimistic local store updates, and the `set-presence`
 * socket emit. Invisible never exists as a wire value — the server masks it
 * to "offline" before broadcasting, so this module also writes the MASKED
 * status ("offline") into local stores to stay consistent with what others
 * see, while keeping the real selection only in localStorage.
 */

import { get, writable, type Readable } from 'svelte/store';
import { getSocket } from './socketConnection';
import { getStoredPresence, storePresence, type PresenceState } from './presenceChoice';
import { currentUser, users, serverMembers } from './socket-manager';

export { getStoredPresence, isPresenceState, type PresenceState } from './presenceChoice';

const chosen = writable<PresenceState>(getStoredPresence());
/** What somebody chose for themselves here, for every place that shows it. */
export const ownPresence: Readable<PresenceState> = chosen;

/// What the rest of the world sees for each self-selected state.
/// Invisible masks to offline (Discord parity — your own dot goes grey too).
export function maskedStatus(presence: PresenceState): 'active' | 'away' | 'busy' | 'offline' {
	switch (presence) {
		case 'away':
			return 'away';
		case 'busy':
			return 'busy';
		case 'invisible':
			return 'offline';
		default:
			return 'active';
	}
}

/** Optimistically flip every local copy of SELF to the masked status. */
function applyLocalStatus(status: 'active' | 'away' | 'busy' | 'offline'): void {
	currentUser.update((me) => (me ? { ...me, status } : me));
	const selfId = get(currentUser)?.id;
	const selfDbId = get(currentUser)?.dbUserId;
	const matchesSelf = (u: { id: string; dbUserId?: number | null }): boolean =>
		(selfDbId != null && u.dbUserId === selfDbId) || u.id === selfId;
	users.update((list) => list.map((u) => (matchesSelf(u) ? { ...u, status } : u)));
	serverMembers.update((list) => list.map((u) => (matchesSelf(u) ? { ...u, status } : u)));
}

/**
 * Select a new presence: persist, optimistically update stores, and emit
 * `set-presence`. Safe to call when offline — the choice persists locally
 * and is re-asserted by `restorePresence()` on the next connect.
 */
export function selectPresence(presence: PresenceState): void {
	storePresence(presence);
	chosen.set(presence);
	applyLocalStatus(maskedStatus(presence));
	getSocket()?.emit('set-presence', { presence });
}

/**
 * Re-assert the stored presence after (re)connect. Called once init lands
 * so a page reload restores Invisible/Away/Do not disturb instead of snapping back
 * to Active. No-op for the default state.
 */
export function restorePresence(): void {
	const presence = getStoredPresence();
	chosen.set(presence);
	if (presence === 'active') return;
	getSocket()?.emit('set-presence', { presence });
}
