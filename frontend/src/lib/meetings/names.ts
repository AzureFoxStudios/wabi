/** Names of people in a meeting, from whoever this page knows. */
import { derived } from 'svelte/store';
import { _ } from '$lib/i18n';
import { currentUser, serverMembers, users, type User } from '$lib/socket';

export const nameOfPerson = derived([users, serverMembers, currentUser, _], ([$users, $members, $me, $_]) => {
	const known = new Map<number, string>();
	for (const user of [...($users as User[]), ...($members as User[])]) if (user.dbUserId) known.set(Number(user.dbUserId), user.username);
	return (id: number, you = true): string => (you && id === $me?.dbUserId ? $_('meet.you') : known.get(id) ?? $_('project_schedule.member_id', { values: { id } }));
});
