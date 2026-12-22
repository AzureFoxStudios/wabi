import { get, writable } from 'svelte/store';
import { getAuthToken, onAuthSessionCleared } from './authSession';
import { isGuestAccount } from './guestAccount';
import { getServerUrl, normalizeServerUrl } from './serverUrl';

/**
 * Permanent handles, by server and account. The live member list carries none, so a screen that
 * shows one asks GET /api/user/profile/{id} for it. Handles never change, so one answer is kept
 * until sign-out.
 */
export const userHandles = writable<Record<string, string>>({});
const asked = new Set<string>();

type Person = { dbUserId?: number | null; handle?: string | null; username?: string | null; highestRole?: string | null; isRegistered?: boolean };

const keyFor = (server: string, id: number): string => `${normalizeServerUrl(server)}|${id}`;
/** An open profile asks again on every live update; a refusal must not become a stream of requests. */
const RETRY_AFTER_MS = 30_000;

onAuthSessionCleared((server) => {
	const ofServer = (key: string) => key.startsWith(`${normalizeServerUrl(server)}|`);
	for (const key of asked) if (ofServer(key)) asked.delete(key);
	userHandles.update((known) => Object.fromEntries(Object.entries(known).filter(([key]) => !ofServer(key))));
});

export function knownHandle(person: Person | null | undefined, handles: Record<string, string>): string {
	// A guest's handle is only their display name again.
	if (!person || isGuestAccount(person)) return '';
	const handle = person.handle || (person.dbUserId ? handles[keyFor(getServerUrl(), person.dbUserId)] : '') || '';
	return handle.trim().replace(/^@/, '');
}

/** "@handle" when the handle is known, else the plain display name: a display name is not something to @. */
export function handleLabel(person: Person | null | undefined, handles: Record<string, string>): string {
	const handle = knownHandle(person, handles);
	return handle ? `@${handle}` : (person?.username ?? '');
}

export async function loadHandle(person: Person | null | undefined, request: typeof fetch = fetch): Promise<void> {
	const id = person?.dbUserId;
	const server = getServerUrl();
	const token = getAuthToken(server);
	if (!id || !token || knownHandle(person, get(userHandles)) || isGuestAccount(person)) return;
	const key = keyFor(server, id);
	if (asked.has(key)) return;
	asked.add(key);
	try {
		const response = await request(`${server}/api/user/profile/${id}`, { headers: { Authorization: `Bearer ${token}` }, credentials: 'include' });
		if (!response.ok) throw new Error(`profile ${response.status}`);
		const { handle } = await response.json();
		if (!asked.has(key) || typeof handle !== 'string' || !handle.trim()) return;
		userHandles.update((known) => ({ ...known, [key]: handle }));
	} catch (error) {
		setTimeout(() => asked.delete(key), RETRY_AFTER_MS);
		console.warn('[profile] handle did not load', error);
	}
}
