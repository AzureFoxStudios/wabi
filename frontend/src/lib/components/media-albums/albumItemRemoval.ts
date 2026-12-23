import type { MediaAlbumItem } from '$lib/api/albums';

/** Whether to offer "Delete" on an album item. The server decides again. */
export function mayOfferItemRemoval(
	item: Pick<MediaAlbumItem, 'uploadedBy' | 'addedBy'>,
	albumCreatedBy: number | null,
	dbUserId: number | null,
	canModerate: boolean
): boolean {
	return canModerate || (dbUserId !== null && [item.uploadedBy, item.addedBy, albumCreatedBy].includes(dbUserId));
}
