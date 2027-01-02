import { derived, writable } from 'svelte/store';
import { onAuthSessionCleared } from './authSession';
import { displayEnhancementSettingsStore } from './displayEnhancements';
import { coverName } from './hiddenWords';
import { activeServerSpoilAll, activeServerUnspoilAll } from './serverSettings';
import { getServerUrl, normalizeServerUrl } from './serverUrl';

/** What this person uncovered. Forgotten when the page is loaded again, and when they sign out. */
const opened = writable<ReadonlySet<string>>(new Set());
/** Ids count from one on every server. */
const keyOf = (id: string) => `${getServerUrl()} ${id}`;

/** A message as it was when somebody looked at it. */
type Said = { id: string; text?: string | null };
/** The name of the cover over a whole message. Its words are part of it, so that an edit covers it again. */
export const coverOfAll = (message: Said): string => coverName(message.id, message.text ?? '');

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
 * Whether a message is covered, or a picture of a gallery or an album by its id: the same choices for all of them.
 * `roomToo`: the channel hides everything in it.
 */
export const isCovered = derived(
	[activeServerUnspoilAll, activeServerSpoilAll, displayEnhancementSettingsStore, opened],
	([showAll, hideAll, mine, ids]) =>
		(what: string | Said, marked: boolean, roomToo = false): boolean =>
			!showAll && (marked || roomToo || hideAll || mine.spoilerAllMessagesEnabled) && !ids.has(keyOf(typeof what === 'string' ? what : coverOfAll(what)))
);
