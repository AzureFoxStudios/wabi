/** `channel-access-policy-updated`. Every field is left out for people who may not know it. */
export interface ChannelAccessPolicyUpdate {
	channelId?: string;
	roleChangedUserId?: number;
	reactionRolesMessageId?: string;
	communityRolesRevision?: number;
}

/**
 * Whether this news can change which rooms the signed-in person may open, so that
 * the room list has to be asked for again.
 *
 * The server sends `{}` when it could not tell who may know the room: that has to
 * refresh. Someone else's roles, or a role reaction, change only what the role
 * lists show.
 */
export function accessPolicyUpdateRefreshesRooms(payload: ChannelAccessPolicyUpdate | undefined, selfUserId: number | undefined): boolean {
	const othersRoles =
		typeof payload?.roleChangedUserId === 'number' && selfUserId !== undefined && payload.roleChangedUserId !== selfUserId;
	return !othersRoles && typeof payload?.reactionRolesMessageId !== 'string';
}
