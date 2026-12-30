import type { MediaAlbumItem } from '$lib/api/albums';
import { voiceModeratorOutranks } from '$lib/voiceModerationRank';

/**
 * Whether somebody deletes this album and puts it in order, by the rule the server decides by again: whoever
 * made it, and staff who stand above them. `role` is null where staff have no say. `adminsOnAdmins` is the
 * owner's switch for two admins; it counts for deleting, not for the order.
 */
export function managesAlbumByRank(createdBy: number, dbUserId: number | null, role: string | null | undefined, creatorRole: string | null | undefined, adminsOnAdmins = false): boolean {
	if (dbUserId === null) return false;
	return createdBy === dbUserId || voiceModeratorOutranks(role, creatorRole, adminsOnAdmins);
}

/**
 * Whether to offer "Delete" on an album item, by the rule the server decides by again. Staff act on
 * whoever uploaded the file, and only from above. When nobody knows who did, it may be anyone, so only
 * the server's owner does. `role` is null where staff have no say: in private conversations.
 */
export function mayOfferItemRemoval(
	item: Pick<MediaAlbumItem, 'uploadedBy' | 'addedBy'>,
	albumCreatedBy: number | null,
	dbUserId: number | null,
	role: string | null | undefined,
	uploaderRole: string | null | undefined
): boolean {
	if (dbUserId === null) return false;
	if ([item.uploadedBy, item.addedBy, albumCreatedBy].includes(dbUserId)) return true;
	return item.uploadedBy ? voiceModeratorOutranks(role, uploaderRole) : role?.toLowerCase() === 'owner';
}
