import { get } from 'svelte/store';
import { _ } from './i18n';
import { slugify, type ObjectRefRecord } from './objectRefRegistry';
import type { GalleryItem } from './galleryStore';

/** A work as a reference, a link or a card elsewhere. A spoiler shows neither its name nor its picture there. */
export function galleryRef(item: GalleryItem, channelId: string): ObjectRefRecord {
	return {
		kind: 'gallery_work',
		id: item.id,
		// References in messages name the work by this: it stays what it was before the mark.
		slug: slugify(item.attachmentName),
		title: item.spoiler ? get(_)('gallery.spoiler') : item.attachmentName,
		channelId,
		subtitle: item.creator?.username || undefined,
		thumbUrl: item.spoiler ? undefined : item.attachmentUrl,
		updatedAt: item.uploadedAt
	};
}
