/** Names and colors of people in rows between the messages. */
import { derived } from 'svelte/store';
import { _ } from '$lib/i18n';
import type { CardPerson } from '$lib/projectCards';
import { serverMembers, users, type User } from '$lib/socket';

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
