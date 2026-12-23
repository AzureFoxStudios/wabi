import { derived } from 'svelte/store';
import { _ } from '$lib/i18n';
import { currentUser, serverMembers, users } from '$lib/socket';
import { resolveUserDisplayName } from '$lib/localNicknames';
import type { LoreRevision } from './revisions';

/** Who made a revision, in words: `$revisionAuthor(revision)`. */
export const revisionAuthor = derived([_, currentUser, users, serverMembers], ([$_, $currentUser, $users, $serverMembers]) =>
	(revision: Pick<LoreRevision, 'authorId' | 'authorName'>): string => {
		const id = revision.authorId;
		// You, then people online, then the server's member list: whichever knows this id first.
		const user = id ? [$currentUser, ...$users, ...$serverMembers].find((member) => member?.dbUserId === id) : undefined;
		if (user) return resolveUserDisplayName(user, revision.authorName ?? $_('lore_log.unknown_author', { values: { id } }));
		if (revision.authorName) return revision.authorName;
		return id ? $_('lore_log.unknown_author', { values: { id } }) : $_('lore_history.author_unavailable');
	}
);
