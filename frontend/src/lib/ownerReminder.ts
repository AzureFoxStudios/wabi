/**
 * What the owner of a place is reminded of, one thing at a time (`OwnerReminder.svelte`): that the place
 * on this computer is shut while they stand in somebody else's, and, from their second day on, that
 * nobody can give them a new password unless they have recovery codes.
 */
import { sharedAddress } from './desktopHostFlow';
import { hasOwnPlace, type HostStatus } from './hosting/status';

type Store = Pick<Storage, 'getItem' | 'setItem'>;

const HOUR = 3_600_000;
/** "Later" is a week: often enough for something that can't be repaired afterwards. */
const LATER = 7 * 24 * HOUR;
const codesKey = (server: string, account: string | number) => `wabi.owner.codes.v1:${encodeURIComponent(server)}:${account}`;

type Kept = { since: number; later: number };
function kept(store: Store, key: string): Kept | null {
	try {
		const value = JSON.parse(store.getItem(key) ?? 'null') as Partial<Kept> | null;
		return typeof value?.since === 'number' && typeof value.later === 'number' ? { since: value.since, later: value.later } : null;
	} catch { return null; }
}

/** Whether today is the day to ask. The first visit on a device only notes when that was. */
export function codesAreDue(store: Store, server: string, account: string | number, now = Date.now()): boolean {
	const key = codesKey(server, account), note = kept(store, key);
	if (!note) {
		try { store.setItem(key, JSON.stringify({ since: now, later: 0 })); } catch { /* then it is asked another time */ }
		return false;
	}
	// Whoever starts a place shortly before midnight has not come to their second day a minute later.
	return now >= note.later && now - note.since >= 8 * HOUR && new Date(now).toDateString() !== new Date(note.since).toDateString();
}

export function askForCodesLater(store: Store, server: string, account: string | number, now = Date.now()): void {
	const key = codesKey(server, account);
	try { store.setItem(key, JSON.stringify({ since: kept(store, key)?.since ?? now, later: now + LATER })); } catch { /* it is asked again next time */ }
}

export type OwnPlace = 'closed' | 'alone';
/**
 * The place on this computer, seen from somebody else's: `closed` while it does not run, `alone` while it
 * runs for this computer only. Null when friends can get in, and for a place nobody was ever let into.
 * Also null for a running place whose friends come over https: that door is not Wabi's, and may be open.
 */
export function ownPlaceShut(store: Store, host: HostStatus, activeServer: string, signedInThere = false): OwnPlace | null {
	const address = sharedAddress(store, host);
	if (!address || host.localUrl === activeServer || !hasOwnPlace(host, signedInThere)) return null;
	if (!host.running) return 'closed';
	return host.sharing !== 'local' || address.startsWith('https:') ? null : 'alone';
}
