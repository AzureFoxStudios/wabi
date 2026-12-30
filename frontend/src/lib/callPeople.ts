/** Who is in a direct or group call. A voice room has a list from the server; here the call itself knows its people. */
import { derived } from 'svelte/store';
import { activeCalls, isDeafened, isMuted } from './callingStateStores';
import { currentUser, serverMembers, users } from './presenceIdentity';
import type { CallSession } from './callSessionTypes';
import type { User } from './socket-types';

/** `id` as the lists of a call have it: user-2. */
export const personById = (people: User[], id: string): User | undefined => people.find((one) => one.id === id || `user-${one.dbUserId}` === id);

/** Everybody in it for the call pages, this person too, as in the list of a voice room. */
export const peopleInCall = derived([currentUser, users, serverMembers, activeCalls, isMuted, isDeafened], ([me, here, members, calls, muted, deafened]) =>
	(call: Pick<CallSession, 'kind' | 'participants'>) => {
		// Through a media server of its own (LiveKit) a group hears of its people by their sound alone.
		const heard = call.kind === 'group' ? calls.filter((one) => !call.participants.some((known) => known.userId === one.userId)) : [];
		return [
			...(me ? [{ userId: typeof me.dbUserId === 'number' ? `user-${me.dbUserId}` : me.id, username: me.username, profilePicture: me.profilePicture, isMuted: muted, isDeafened: deafened }] : []),
			...[...call.participants, ...heard].map(({ userId, username }) => ({ userId, username, profilePicture: personById([...here, ...members], userId)?.profilePicture }))
		];
	});
