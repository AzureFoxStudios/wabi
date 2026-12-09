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

export function voiceModeratorOutranks(actorRole: string | null | undefined, targetRole: string | null | undefined): boolean {
	return rank(actorRole) > rank(targetRole);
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
