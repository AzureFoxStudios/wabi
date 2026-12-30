import type { User } from '$lib/socket-types';
import { getUserByIdentityId, type UserLookup } from '$lib/userLookupStore';

type ReactionUser = Pick<User, 'id' | 'dbUserId' | 'username'>;

function identityKey(id: string): string {
	return /^\d+$/.test(id) ? `user-${id}` : id;
}

function matchesUser(id: string, user: ReactionUser): boolean {
	const identity = identityKey(id);
	return (Boolean(id && user.id) && identity === identityKey(user.id)) ||
		(user.dbUserId !== undefined && identity === `user-${user.dbUserId}`);
}

/**
 * Resolve only an attested matching identity; absence must never imply "me". The current user is
 * null between signing in and the server's first snapshot, while messages can already be drawn.
 */
export function reactionPresentation(
	userIds: string[],
	people: UserLookup,
	currentUser: ReactionUser | null | undefined,
	unknownLabel: string
): { userReacted: boolean; tooltip: string } {
	return {
		userReacted: Boolean(currentUser) && userIds.some((id) => matchesUser(id, currentUser!)),
		tooltip: userIds.map((id) => {
			const user = getUserByIdentityId(identityKey(id), people) ??
				(currentUser && matchesUser(id, currentUser) ? currentUser : undefined);
			return user?.username || unknownLabel;
		}).join(', ')
	};
}
