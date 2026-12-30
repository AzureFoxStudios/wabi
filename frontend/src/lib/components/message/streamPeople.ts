/** People in the stream: who wrote and reacted, and names and colors in rows between the messages. */
import { derived } from 'svelte/store';
import { _ } from '$lib/i18n';
import type { CardPerson } from '$lib/projectCards';
import { serverMembers, users } from '$lib/presenceIdentity';
import type { User } from '$lib/socket-types';
import { createUserLookupStore, getUserByIdentityId, getUserByMessageAuthor, type UserLookup } from '$lib/userLookupStore';

/** Everybody with an account here, or a message would lose its author when they close the app. The row of somebody who is online wins. */
export const people = createUserLookupStore(derived([serverMembers, users], ([$members, $online]) => [...$members, ...$online]));

/** Who wrote a message. An account that is gone is nobody, not whoever has its name now. */
export function authorOf(message: { userId?: string; user?: string }, known: UserLookup): User | undefined {
	const account = /^(?:user-)?(\d+)$/.exec(message.userId ?? '')?.[1];
	return account ? getUserByIdentityId(`user-${account}`, known) : getUserByMessageAuthor(message, known);
}

/** `$colorOf(id)`: the color a member chose, or null. */
export const colorOf = derived([serverMembers, users], ([$members, $users]) => (id: number): string | null => {
	const same = (user: User) => Number(user.dbUserId) === id;
	return ($members as User[]).find(same)?.color ?? ($users as User[]).find(same)?.color ?? null;
});

/** `$namesIn(people)(id)`: a name, for a bot with a word that says so. */
export const namesIn = derived(_, ($_) => (people: readonly CardPerson[]) => {
	const known = new Map(people.map((person) => [person.id, person]));
	return (id: number): string => {
		const person = known.get(id);
		return person ? `${person.name}${person.isBot ? $_('spb.bot_suffix') : ''}` : $_('project_schedule.member_id', { values: { id } });
	};
});
