import { browser } from '$app/environment';
import { get, writable } from 'svelte/store';
import { expressionScope } from './stickers/preferences';

/** One list used to serve every server and account. It is only read now, by an account that has none yet. */
const OLD_KEY = 'wabi.pinDms.pinnedConversationIds';
const keyFor = (scope: string) => `${OLD_KEY}.v2.${scope}`;

function sanitizePinnedIds(input: unknown): string[] {
	if (!Array.isArray(input)) return [];
	const normalized = input
		.map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
		.filter(Boolean);
	return normalized.filter((value, index) => normalized.indexOf(value) === index);
}

function readPinnedIds(scope: string): string[] {
	if (!scope) return [];
	try {
		// `??`: somebody who took every pin away keeps an empty list, not the old one.
		return sanitizePinnedIds(JSON.parse(localStorage.getItem(keyFor(scope)) ?? localStorage.getItem(OLD_KEY) ?? '[]'));
	} catch {
		return [];
	}
}

/**
 * The pinned conversations of the account on screen, on this device. Empty while nobody is known
 * yet. An id that is not in the list of conversations stays: the list may not have arrived.
 */
export const pinnedDmIdsStore = writable<string[]>([]);

if (browser) {
	let scope = '';
	expressionScope.subscribe((next) => {
		if (next === scope) return;
		scope = ''; // what is read now is not a choice to write back
		pinnedDmIdsStore.set(readPinnedIds(next));
		scope = next;
	});
	pinnedDmIdsStore.subscribe((ids) => {
		if (!scope) return;
		try {
			localStorage.setItem(keyFor(scope), JSON.stringify(sanitizePinnedIds(ids)));
		} catch {
			// best-effort persistence
		}
	});
}

export function isPinnedDm(channelId: string, pinnedIds: string[] = get(pinnedDmIdsStore)): boolean {
	return pinnedIds.includes(channelId);
}

export function setPinnedDm(channelId: string, pinned: boolean): void {
	const normalizedId = channelId.trim();
	if (!normalizedId) return;
	pinnedDmIdsStore.update((current) => {
		const alreadyPinned = current.includes(normalizedId);
		if (pinned && !alreadyPinned) return [...current, normalizedId];
		if (!pinned && alreadyPinned) return current.filter((id) => id !== normalizedId);
		return current;
	});
}

export function togglePinnedDm(channelId: string): void {
	setPinnedDm(channelId, !isPinnedDm(channelId));
}
