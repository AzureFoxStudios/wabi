import { getServerUrl } from './serverUrl';

export type PresenceState = 'active' | 'away' | 'busy' | 'invisible';

/** One for each server: going invisible on one says nothing about another. Without the server it is the choice from before. */
const PRESENCE_KEY = 'wabi:presence';

export function isPresenceState(value: unknown): value is PresenceState {
	return value === 'active' || value === 'away' || value === 'busy' || value === 'invisible';
}

export function getStoredPresence(server = getServerUrl()): PresenceState {
	try {
		const raw = localStorage.getItem(`${PRESENCE_KEY}:${server}`) ?? localStorage.getItem(PRESENCE_KEY);
		if (isPresenceState(raw)) return raw;
	} catch {
		// localStorage unavailable (private mode) — default to active
	}
	return 'active';
}

export function storePresence(presence: PresenceState, server = getServerUrl()): void {
	try {
		localStorage.setItem(`${PRESENCE_KEY}:${server}`, presence);
	} catch {
		// ignore
	}
}

/** The same community at another address: whoever is invisible there stays invisible. */
export function carryPresence(from: string, to: string): void {
	storePresence(getStoredPresence(from), to);
}
