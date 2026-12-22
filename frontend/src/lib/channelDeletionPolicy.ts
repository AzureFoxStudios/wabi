/** The owner's "Admins may delete channels" switch (`channel_deletion`). Off unless the server says `true`. */
import { derived } from 'svelte/store';
import { currentUser } from '$lib/socket';
import { activeOwnerPolicy } from './ownerPolicyStore';

export const adminsMayDelete = (config: Record<string, unknown>): boolean => config.adminsMayDelete === true;

/** The owner always; an admin only while the switch is on. The server decides again on every delete. */
export function mayDeleteChannels(role: string | null | undefined, switchOn: boolean): boolean {
	return role === 'owner' || (role === 'admin' && switchOn);
}

export const channelDeletionPolicy = activeOwnerPolicy('channel_deletion', 'channel-deletion-policy-updated', adminsMayDelete);

export const canDeleteCommunityChannel = derived([currentUser, channelDeletionPolicy], ([$user, $policy]) =>
	mayDeleteChannels($user?.highestRole, $policy.relaxed)
);
