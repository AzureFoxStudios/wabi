import { get } from 'svelte/store';
import { findAlbumRoom } from './api/albums';
import { getAuthToken } from './authSession';
import { _ } from './i18n';
import { slugify, type ObjectRefRecord } from './objectRefRegistry';
import type { GalleryItem } from './galleryStore';

/** A work as a reference, a link or a card elsewhere. A spoiler shows neither its name nor its picture there. */
export function galleryRef(item: GalleryItem, channelId: string): ObjectRefRecord {
	return {
		kind: 'gallery_work',
		id: item.id,
		// References in messages name the work by this: it stays what it was before the mark. A title without
		// any Latin letter leaves nothing of itself here.
		slug: slugify(item.attachmentName) || item.id,
		title: item.spoiler ? get(_)('gallery.spoiler') : item.attachmentName,
		channelId,
		subtitle: item.creator?.username || undefined,
		thumbUrl: item.spoiler ? undefined : item.attachmentUrl,
		updatedAt: item.uploadedAt
	};
}

/** The room a work is in, by its album. Null when this account finds no such album; throws when nobody could say. */
export async function findWorkRoom(workId: string): Promise<string | null> {
	const albumId = /^album-(.+?)-item-/.exec(workId)?.[1];
	const token = getAuthToken();
	return albumId && token ? findAlbumRoom(token, albumId) : null;
}
