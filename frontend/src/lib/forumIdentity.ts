import { derived } from 'svelte/store';
import { currentUser, serverMembers, users } from './presenceIdentity';
import type { User } from './socket-types';
import { voiceModeratorOutranks } from './voiceModerationRank';

export function buildForumAuthorLookup(members: User[], online: User[], self: User | null): Map<number, User> {
 const lookup = new Map<number, User>();
 for (const user of [...members, ...online, ...(self ? [self] : [])]) {
  if (typeof user.dbUserId === 'number' && user.dbUserId > 0) lookup.set(user.dbUserId, user);
 }
 return lookup;
}
export const forumAuthors = derived([serverMembers, users, currentUser], ([members, online, self]) => buildForumAuthorLookup(members, online, self));
/**
 * Own post, or staff who strictly outrank the author, as the server checks (an author missing
 * from the roster reads as a member). The server stays the authority.
 */
export function canManageForumPost(user: User | null, authorId: number, authorRole?: string | null): boolean {
 return !!user?.dbUserId && user.isRegistered !== false && (user.dbUserId === authorId || voiceModeratorOutranks(user.highestRole, authorRole));
}
