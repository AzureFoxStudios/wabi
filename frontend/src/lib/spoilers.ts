import { derived, writable } from 'svelte/store';
import { onAuthSessionCleared } from './authSession';
import { displayEnhancementSettingsStore } from './displayEnhancements';
import { activeServerSpoilAll, activeServerUnspoilAll } from './serverSettings';
import { getServerUrl, normalizeServerUrl } from './serverUrl';

/** The pictures this person uncovered. Forgotten when the page is loaded again. */
const opened = writable<ReadonlySet<string>>(new Set());
/** Ids count from one on every server. */
const keyOf = (id: string) => `${getServerUrl()} ${id}`;

export function uncover(id: string): void {
	opened.update((ids) => new Set(ids).add(keyOf(id)));
}

// With who signs out of a server, or whose sign-in there ran out, goes what they had opened on it: the next
// person on this device presses for themselves.
onAuthSessionCleared((server) => opened.update((ids) => new Set([...ids].filter((id) => {
	const from = normalizeServerUrl(id.slice(0, id.indexOf(' ')));
	return from && from !== server;
}))));

/** For somebody who marks a picture they had open: it goes under its cover for them too. */
export function coverAgain(id: string): void {
	opened.update((ids) => new Set([...ids].filter((other) => other !== keyOf(id))));
}

/** Whether it is covered for the others, whatever this person uncovered for themselves. What leaves the room goes by this. */
export const isCoveredForAll = derived(activeServerSpoilAll, (hideAll) => (marked: boolean, roomToo = false): boolean => marked || roomToo || hideAll);

/**
 * Whether a picture of a gallery or an album is covered: the same choices as for a message.
 * `roomToo`: the channel hides everything in it.
 */
export const isCovered = derived(
	[activeServerUnspoilAll, activeServerSpoilAll, displayEnhancementSettingsStore, opened],
	([showAll, hideAll, mine, ids]) =>
		(id: string, marked: boolean, roomToo = false): boolean =>
			!showAll && (marked || roomToo || hideAll || mine.spoilerAllMessagesEnabled) && !ids.has(keyOf(id))
);
