import { get } from 'svelte/store';
import { findAlbumRoom } from './api/albums';
import { getAuthToken } from './authSession';
import { _ } from './i18n';
import { listedPicture } from './listedPicture';
import { slugify, type ObjectRefRecord } from './objectRefRegistry';
import type { GalleryItem } from './galleryStore';

/**
 * A work as a reference, a link or a card elsewhere. What is covered shows neither its name nor its picture there.
 * A spoiler is always covered: whoever took the cover off for themselves did not do so for others. `covered` is
 * for what this person or the room covers besides.
 */
export function galleryRef(item: GalleryItem, channelId: string, covered = false): ObjectRefRecord {
	const hidden = covered || item.spoiler;
	return {
		kind: 'gallery_work',
		id: item.id,
		// References in messages name the work by this: it stays what it was before the mark. A title without
		// any Latin letter leaves nothing of itself here.
		slug: slugify(item.attachmentName) || item.id,
		title: hidden ? get(_)('gallery.spoiler') : item.attachmentName,
		channelId,
		subtitle: item.creator?.username || undefined,
		thumbUrl: hidden ? undefined : listedPicture(item.attachmentUrl, item),
		covered: hidden || undefined,
		updatedAt: item.uploadedAt
	};
}

/** The same for what somebody sends out of here: the words of a reference are its name, so a covered work goes by its number. */
export function sharedGalleryRef(item: GalleryItem, channelId: string, covered: boolean): ObjectRefRecord {
	const ref = galleryRef(item, channelId, covered);
	return covered || item.spoiler ? { ...ref, slug: ref.id } : ref;
}

/**
 * The same for this person's own lists: whoever uncovered a work reads its name there, and what they send
 * with it still does not say it. `forOthers`: the others see a cover.
 */
export function listedGalleryRef(item: GalleryItem, channelId: string, forMe: boolean, forOthers: boolean): ObjectRefRecord {
	const sent = sharedGalleryRef(item, channelId, forMe || forOthers);
	return { ...galleryRef(item, channelId, forMe), covered: sent.covered, sentAs: sent.title };
}

/** The room a work is in, by its album. Null when this account finds no such album; throws when nobody could say. */
export async function findWorkRoom(workId: string): Promise<string | null> {
	const albumId = /^album-(.+?)-item-/.exec(workId)?.[1];
	const token = getAuthToken();
	return albumId && token ? findAlbumRoom(token, albumId) : null;
}
