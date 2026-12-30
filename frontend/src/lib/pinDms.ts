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

let scope = '';
/** The device did not take the last change, so only this window knows the list. */
let onlyHere = false;

if (browser) {
	expressionScope.subscribe((next) => {
		if (next === scope) return;
		scope = next;
		onlyHere = false;
		pinnedDmIdsStore.set(readPinnedIds(next));
	});
	// The conversations can be open in a window of their own, or in a second tab. Only the other windows hear this.
	window.addEventListener('storage', ({ key }) => {
		if (scope && key === keyFor(scope)) pinnedDmIdsStore.set(readPinnedIds(scope));
	});
}

export function isPinnedDm(channelId: string, pinnedIds: string[] = get(pinnedDmIdsStore)): boolean {
	return pinnedIds.includes(channelId);
}

export function setPinnedDm(channelId: string, pinned: boolean): void {
	const id = channelId.trim();
	if (!id || !scope) return;
	// Another window may have changed the list since this one read it.
	const kept = onlyHere ? get(pinnedDmIdsStore) : readPinnedIds(scope);
	const others = kept.filter((one) => one !== id);
	const next = !pinned ? others : kept.includes(id) ? kept : [...others, id];
	try {
		localStorage.setItem(keyFor(scope), JSON.stringify(next));
		onlyHere = false;
	} catch {
		onlyHere = true;
	}
	pinnedDmIdsStore.set(next);
}

export function togglePinnedDm(channelId: string): void {
	setPinnedDm(channelId, !isPinnedDm(channelId));
}
