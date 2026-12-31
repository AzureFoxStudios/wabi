import type { User } from '$lib/socket';
import { derived, get } from 'svelte/store';
import { listOfAllWindows } from './listOfAllWindows';
import { getServerScopedUserKey, peopleTrackerStore } from './peopleTracker';

export const MAX_LOCAL_NICKNAME_LENGTH = 40;

const LOCAL_NICKNAMES_STORAGE_KEY = 'wabi.localNicknames.v1';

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

// Older ones do not say which server they are for. They go to the one where this device has met that
// account. With two such servers nobody can tell, and the nickname is not shown.
nicknamesOfAllServers.update((all) => {
	const old = Object.keys(all).filter((key) => !key.includes('::'));
	if (old.length === 0) return all;
	const next = { ...all };
	for (const key of old) {
		const met = Object.values(get(peopleTrackerStore)).filter((person) => person.stableUserId === key);
		if (met.length !== 1) continue;
		next[met[0].key] ??= all[key];
		delete next[key];
	}
	return next;
});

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

export function clearAllLocalNicknames(): void {
	const here = new Set(Object.keys(get(localNicknamesStore)).map(nicknameKey));
	nicknamesOfAllServers.update((all) => Object.fromEntries(Object.entries(all).filter(([key]) => !here.has(key))));
}
