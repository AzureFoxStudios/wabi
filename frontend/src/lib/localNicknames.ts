import type { User } from '$lib/socket';
import { derived, get } from 'svelte/store';
import { listOfAllWindows } from './listOfAllWindows';
import { getServerScopedUserKey, peopleTrackerStore } from './peopleTracker';

export const MAX_LOCAL_NICKNAME_LENGTH = 40;

const LOCAL_NICKNAMES_STORAGE_KEY = 'wabi.localNicknames.v2';
/** The same until January 2027, without the server. Read once, and left alone: a tab that still runs that version writes it. */
const BEFORE_KEY = 'wabi.localNicknames.v1';

export type LocalNicknamesMap = Record<string, string>;

function sanitizeIdentityKey(value: unknown): string {
	if (typeof value !== 'string') return '';
	return value.trim();
}

function sanitizeNickname(rawValue: unknown): string {
	if (typeof rawValue !== 'string') return '';
	const trimmed = rawValue.trim();
	if (!trimmed) return '';
	if (trimmed.length <= MAX_LOCAL_NICKNAME_LENGTH) return trimmed;
	return trimmed.slice(0, MAX_LOCAL_NICKNAME_LENGTH).trim();
}

function sanitizeNicknamesMap(input: unknown): LocalNicknamesMap {
	if (!input || typeof input !== 'object') return {};
	const source = input as Record<string, unknown>;
	const next: LocalNicknamesMap = {};
	for (const [rawKey, rawValue] of Object.entries(source)) {
		const key = sanitizeIdentityKey(rawKey);
		const nickname = sanitizeNickname(rawValue);
		if (!key || !nickname) continue;
		next[key] = nickname;
	}
	return next;
}

/** Of every server: the account behind `user-2` is somebody else on the next one. */
const nicknamesOfAllServers = listOfAllWindows<LocalNicknamesMap>(LOCAL_NICKNAMES_STORAGE_KEY, sanitizeNicknamesMap, {});
const nicknameKey = (identityKey: string): string => getServerScopedUserKey({ id: identityKey, dbUserId: undefined });

function nicknamesFromBefore(): LocalNicknamesMap {
	try {
		if (localStorage.getItem(LOCAL_NICKNAMES_STORAGE_KEY) !== null) return {};
		return sanitizeNicknamesMap(JSON.parse(localStorage.getItem(BEFORE_KEY) || '{}'));
	} catch {
		return {};
	}
}

/**
 * Where a nickname from before belongs. With one server there is no question. With several it goes to
 * the one where this device has met that account, or to all addresses where it has the same name.
 */
function placesOf(identityKey: string): string[] {
	const people = Object.values(get(peopleTrackerStore));
	const [server, ...others] = new Set(people.map((person) => person.serverUrl));
	if (server && others.length === 0) return [getServerScopedUserKey({ id: identityKey, dbUserId: undefined }, server)];
	const met = people.filter((person) => person.stableUserId === identityKey);
	const [name, ...otherNames] = new Set(met.map((person) => person.handleSnapshot || person.usernameSnapshot));
	return met.length === 1 || (name && otherNames.length === 0) ? met.map((person) => person.key) : [];
}

// One that fits nowhere yet stays as it is, and is tried again when the app starts.
nicknamesOfAllServers.update((all) => {
	const before = nicknamesFromBefore();
	const old = Object.entries({ ...before, ...all }).filter(([key]) => !key.includes('::'));
	if (old.length === 0) return all;
	const next = { ...before, ...all };
	for (const [key, nickname] of old) {
		const places = placesOf(key);
		for (const place of places) next[place] ??= nickname;
		if (places.length > 0) delete next[key];
	}
	return next;
});

/** How many this device keeps, for all servers. */
export const localNicknameCount = derived(nicknamesOfAllServers, (all) => Object.keys(all).length);

/** The nicknames on this window's server, by `getUserIdentityKey`. */
export const localNicknamesStore = derived(nicknamesOfAllServers, (all): LocalNicknamesMap => {
	const here = nicknameKey('?').slice(0, -encodeURIComponent('?').length);
	return Object.fromEntries(Object.entries(all).flatMap(([key, nickname]) => (key.startsWith(here) ? [[decodeURIComponent(key.slice(here.length)), nickname]] : [])));
});

export function getUserIdentityKey(
	user: Pick<User, 'id' | 'dbUserId'> | null | undefined
): string {
	if (!user) return '';
	if (typeof user.dbUserId === 'number' && Number.isFinite(user.dbUserId)) {
		return `user-${user.dbUserId}`;
	}
	return sanitizeIdentityKey(user.id);
}

export function getLocalNicknameByIdentityKey(identityKey: string | null | undefined): string {
	const normalizedKey = sanitizeIdentityKey(identityKey);
	if (!normalizedKey) return '';
	return get(localNicknamesStore)[normalizedKey] || '';
}

export function getLocalNicknameForUser(
	user: Pick<User, 'id' | 'dbUserId'> | null | undefined
): string {
	return getLocalNicknameByIdentityKey(getUserIdentityKey(user));
}

export function resolveUserDisplayName(
	user: Pick<User, 'id' | 'dbUserId' | 'username'> | null | undefined,
	fallback = 'Unknown User'
): string {
	const nickname = getLocalNicknameForUser(user);
	if (nickname) return nickname;
	return user?.username?.trim() || fallback;
}

export function setLocalNicknameForUser(
	user: Pick<User, 'id' | 'dbUserId'> | null | undefined,
	rawNickname: string
): string {
	const identityKey = getUserIdentityKey(user);
	if (!identityKey) return '';
	const nickname = sanitizeNickname(rawNickname);
	const key = nicknameKey(identityKey);
	nicknamesOfAllServers.update((current) => {
		const next = { ...current };
		if (nickname) {
			next[key] = nickname;
		} else {
			delete next[key];
		}
		return sanitizeNicknamesMap(next);
	});
	return nickname;
}

export function clearLocalNicknameForUser(
	user: Pick<User, 'id' | 'dbUserId'> | null | undefined
): void {
	const identityKey = getUserIdentityKey(user);
	if (!identityKey) return;
	const key = nicknameKey(identityKey);
	nicknamesOfAllServers.update((current) => {
		if (!(key in current)) return current;
		const next = { ...current };
		delete next[key];
		return sanitizeNicknamesMap(next);
	});
}

/** All of them, on every server. */
export function clearAllLocalNicknames(): void {
	nicknamesOfAllServers.set({});
	try { localStorage.removeItem(BEFORE_KEY); } catch { /* Then nothing was kept there. */ }
}
