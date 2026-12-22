/**
 * Voice kick and moving another member mirror the server's `voice_moderator_outranks`
 * (core/crates/wabi-server/src/socketio/voice_moderation.rs): the actor must rank above the
 * target (owner > admin > moderator > everyone else). The server stays the authority; this
 * only keeps the sidebar from offering a control the server will refuse.
 */
type RankedUser = { id?: string; dbUserId?: number | null; highestRole?: string | null };

function rank(role: string | null | undefined): number {
	switch ((role || '').toLowerCase()) {
		case 'owner': return 3;
		case 'admin': return 2;
		case 'mod': case 'moderator': return 1;
		default: return 0;
	}
}

/**
 * The owner's "Admins can act on other admins" switch between two admins (re-exported by
 * staffPeerActions.ts, which loads the switch). True only when both roles are admin and the
 * switch is on; the owner acting on an admin is the strict rule, not this. Callers still
 * exclude acting on oneself.
 */
export function peerAdminsAllowed(
	actorRole: string | null | undefined,
	targetRole: string | null | undefined,
	adminsOnAdmins: boolean
): boolean {
	return adminsOnAdmins === true
		&& (actorRole ?? '').toLowerCase() === 'admin'
		&& (targetRole ?? '').toLowerCase() === 'admin';
}

/**
 * `adminsOnAdmins` is the owner's "Admins can act on other admins" switch (staffPeerActions.ts):
 * pass it only where the server's peer-aware form applies (community voice moderation and
 * community message deletion). Omitted, the strict rank rule holds.
 */
export function voiceModeratorOutranks(actorRole: string | null | undefined, targetRole: string | null | undefined, adminsOnAdmins = false): boolean {
	return rank(actorRole) > rank(targetRole) || peerAdminsAllowed(actorRole, targetRole, adminsOnAdmins);
}

/**
 * The highest role known for a member id (`user-<dbUserId>`, or the bare account id that REST
 * message sends carry); unknown reads as a member. Message deletion by staff uses the same rule.
 */
export function voiceMemberRole(uid: string, ...lists: RankedUser[][]): string | undefined {
	for (const list of lists) {
		const found = list.find((u) => u.id === uid || (u.dbUserId != null && (uid === `user-${u.dbUserId}` || uid === String(u.dbUserId))));
		if (found?.highestRole) return found.highestRole;
	}
	return undefined;
}
