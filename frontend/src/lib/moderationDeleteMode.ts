import { writable } from 'svelte/store';
import type { User } from './socket-types';

/**
 * Deletion mode: one click on a message removes it for everyone.
 *
 * Staff turn it on with "/delete" in a channel, after a question. It holds that channel's id, so a
 * click in a chat beside it stays a click. "/delete" again, Esc, the button above the messages and
 * leaving the channel all end it.
 */
export const deletionModeChannel = writable<string | null>(null);

function normalizeRoleName(role: string | null | undefined): string {
	const normalized = String(role || '').trim().toLowerCase();
	return normalized === 'moderator' ? 'mod' : normalized;
}

export function userHasModeratorTools(user: Pick<User, 'highestRole' | 'roles'> | null | undefined): boolean {
	if (!user) return false;
	return [user.highestRole, ...(user.roles || [])].some((role) => ['owner', 'admin', 'mod'].includes(normalizeRoleName(role)));
}
