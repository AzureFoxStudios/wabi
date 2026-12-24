import type { User } from './socket-types';

/**
 * The signed-in person in the lists the server sends. By account number: a display name can be changed,
 * on this device or another one, and the name kept here may meanwhile belong to somebody else. The name
 * decides only while no number is known (a guest), and never against another account's number.
 */
export function selfInRoster(people: User[], accountId: number | null, joinName: string): User | null {
	const name = joinName.trim().toLowerCase();
	if (accountId) {
		const mine = people.find((person) => person.dbUserId === accountId);
		if (mine) return mine;
	}
	return people.find((person) => person.username?.trim().toLowerCase() === name && (!accountId || !person.dbUserId)) ?? null;
}
