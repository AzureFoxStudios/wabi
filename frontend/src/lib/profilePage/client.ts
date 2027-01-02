/**
 * Loads profile pages, one at a time and only when somebody opens a profile. The member list says whether
 * there is a page and which version (`profilePage.rev`), so an unchanged page is not asked for twice.
 */
import { get, writable } from 'svelte/store';
import { authSessionGeneration, getAuthToken, onAuthSessionCleared, onSignedOutHere } from '$lib/authSession';
import { currentUser } from '$lib/presenceIdentity';
import { saveProfilePatch } from '$lib/profileSave';
import { getServerUrl } from '$lib/serverUrl';
import { readHint, readPage, writePage, type ProfilePage } from './model';

const kept = new Map<string, { rev: string; page: ProfilePage | null }>();
const MAX_KEPT = 40;
onAuthSessionCleared(() => kept.clear());

const keyOf = (userId: number) => JSON.stringify([getServerUrl(), userId]);

async function ask(userId: number, method: 'GET' | 'DELETE'): Promise<unknown> {
	const server = getServerUrl(), token = getAuthToken(server), generation = authSessionGeneration(server);
	const response = await fetch(`${server.replace(/\/+$/, '')}/api/user/profile/${userId}/page`, {
		method, headers: token ? { Authorization: `Bearer ${token}` } : {}, credentials: 'omit', cache: 'no-store'
	});
	if (server !== getServerUrl() || generation !== authSessionGeneration(server)) throw new Error('The account changed while the profile was loading.');
	// A server from before profile pages, or somebody this account may not see.
	if (response.status === 404 && method === 'GET') return null;
	if (!response.ok) throw new Error(`Profile page: ${response.status}`);
	return response.json();
}

/** `hint` comes with the person in the member list: null says there is no page, undefined that the server did not say. */
export async function loadProfilePage(userId: number, hint: unknown): Promise<ProfilePage | null> {
	if (hint === null) return null;
	const rev = readHint(hint)?.rev;
	const key = keyOf(userId), known = kept.get(key);
	if (rev && known?.rev === rev) return known.page;
	const page = readPage((await ask(userId, 'GET') as { page?: unknown } | null)?.page);
	kept.delete(key);
	if (page) {
		kept.set(key, { rev: page.rev, page });
		if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
	}
	return page;
}

/** Saves your own page, or takes it down with null, and returns what the server now holds. */
export async function saveProfilePage(page: ProfilePage | null): Promise<ProfilePage | null> {
	const userId = get(currentUser)?.dbUserId;
	if (!userId) throw new Error('Connect to your server to publish profile changes.');
	await saveProfilePatch({ profilePage: page && writePage(page) });
	kept.delete(keyOf(userId));
	return page && loadProfilePage(userId, undefined);
}

/** Staff take somebody's page down. */
export async function removeProfilePage(userId: number): Promise<void> {
	await ask(userId, 'DELETE');
	kept.delete(keyOf(userId));
}

/** Your own full profile, opened from anywhere; `edit` opens it with the tools out. */
export const ownPageRequest = writable<{ edit: boolean } | null>(null);
onSignedOutHere(() => ownPageRequest.set(null));
