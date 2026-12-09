/**
 * Admin controls the server refuses by rank, mirrored so the panels do not offer them. The
 * server stays the authority (api/admin.rs revoke_upload, api/service_access.rs admin_save).
 */
import { looksLikePrivateConversationId } from './dm/dmE2eeState';
import { voiceModeratorOutranks } from './voiceModerationRank';

type UploadRef = { uploaderId: number | null; channelId: string | null };

/**
 * The owner revokes any upload. Another admin needs a recorded uploader it is, or strictly
 * outranks, and not another account's file in a DM or group.
 */
export function canOfferUploadRevoke(
	actor: { dbUserId?: number | null; highestRole?: string | null } | null | undefined,
	file: UploadRef,
	uploaderRole: string | null | undefined,
): boolean {
	if ((actor?.highestRole ?? '').toLowerCase() === 'owner') return true;
	if (file.uploaderId == null || !actor?.dbUserId) return false;
	if (file.uploaderId === actor.dbUserId) return true;
	if (!voiceModeratorOutranks(actor.highestRole, uploaderRole)) return false;
	return !(file.channelId && looksLikePrivateConversationId(file.channelId));
}

/** Only the owner changes what the built-in owner and admin roles reach. */
export function serviceRoleServicesLocked(roleId: string, actorRole: string | null | undefined): boolean {
	return (actorRole ?? '').toLowerCase() !== 'owner' && (roleId === 'builtin:owner' || roleId === 'builtin:admin');
}
