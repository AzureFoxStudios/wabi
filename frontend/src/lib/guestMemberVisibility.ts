/**
 * A guest is told only about people in rooms it has joined. These turn the server's three messages
 * about that into the lists the app already keeps:
 *
 * - `members-visible` { members }: people the guest now shares a room with;
 * - `members-hidden` { dbUserIds }: people it no longer shares a room with;
 * - `people-named` { people }: just a name, for a reaction or post by somebody it shares no room with.
 *
 * Registered members receive only the first, for an AI that was connected. People who are only a name
 * stay out of the lists of people. So does an AI that was disconnected: it only names what it wrote.
 */
import type { User } from './socket-types';

function entries(payload: unknown, key: string): unknown[] {
	const value = payload && typeof payload === 'object' ? (payload as Record<string, unknown>)[key] : null;
	return Array.isArray(value) ? value : [];
}

function visibleMembers(payload: unknown): User[] {
	return entries(payload, 'members').filter((entry): entry is User =>
		Boolean(entry) && typeof (entry as User).id === 'string' && Boolean((entry as User).id));
}

export function mergeVisibleMembers(current: User[], payload: unknown): User[] {
	const incoming = new Map(visibleMembers(payload).map((user) => [user.id, user]));
	if (!incoming.size) return current;
	const merged = current.map((user) => {
		const update = incoming.get(user.id);
		incoming.delete(user.id);
		return update ? { ...user, ...update, nameOnly: update.nameOnly } : user;
	});
	return [...merged, ...incoming.values()];
}

/** Of the people in the message, those who are online now. */
export function onlineSubset(payload: unknown): User[] {
	return visibleMembers(payload).filter((user) => user.status !== 'offline');
}

export function hideMembers(users: User[], serverMembers: User[], payload: unknown): { users: User[]; serverMembers: User[] } {
	const hidden = new Set(entries(payload, 'dbUserIds').filter((id): id is number => typeof id === 'number'));
	if (!hidden.size) return { users, serverMembers };
	const isHidden = (user: User) => typeof user.dbUserId === 'number' && hidden.has(user.dbUserId);
	return {
		users: users.filter((user) => !isHidden(user)),
		serverMembers: serverMembers.map((user) => isHidden(user) ? { ...user, status: 'offline', nameOnly: true } : user)
	};
}

/** Somebody's account ended. An AI stays as a name, or its messages would look like a person's. */
export function endMember(current: User[], dbUserId: number): User[] {
	return current.flatMap((user) => (user.dbUserId !== dbUserId ? [user] : user.isBot ? [{ ...user, status: 'offline' as const, nameOnly: true }] : []));
}

export function nameMembers(current: User[], payload: unknown): User[] {
	const known = new Set(current.map((user) => user.dbUserId));
	const added: User[] = [];
	for (const entry of entries(payload, 'people')) {
		const { dbUserId, username, isBot } = (entry ?? {}) as { dbUserId?: unknown; username?: unknown; isBot?: unknown };
		if (typeof dbUserId !== 'number' || typeof username !== 'string' || !username || known.has(dbUserId)) continue;
		known.add(dbUserId);
		added.push({ id: `user-${dbUserId}`, dbUserId, username, color: '', status: 'offline', nameOnly: true, ...(isBot === true && { isBot }) });
	}
	return added.length ? [...current, ...added] : current;
}

/** The people a list of members shows. The same list when nobody is only a name. */
export function listedMembers(members: User[]): User[] {
	return members.some((user) => user.nameOnly) ? members.filter((user) => !user.nameOnly) : members;
}
