import { guessGalleryMediaKind } from './galleryFilter';

/**
 * What a work is called. It starts out as the name of its file, and becomes a title once somebody
 * gives it one. The end of a file name is only kept where Wabi needs it to know what the file is.
 */
type Named = { attachmentName: string; attachmentMime: string | null };

const END = /\.[a-z0-9]{2,5}$/i;
const endOf = (work: Named) => (guessGalleryMediaKind(null, work.attachmentName) === 'unknown' ? '' : (END.exec(work.attachmentName)?.[0] ?? ''));

/** The title to change, without the end of a file name. */
export function titleOf(work: Named): string {
	const end = endOf(work);
	return end ? work.attachmentName.slice(0, -end.length) : work.attachmentName;
}

/** The name to store for a title. The same title again leaves the name as it was. */
export function nameForTitle(work: Named, title: string): string {
	const next = title.trim();
	if (next === titleOf(work)) return work.attachmentName;
	const kind = guessGalleryMediaKind(work.attachmentMime, work.attachmentName);
	const enough = (kind === 'image' || kind === 'video') && guessGalleryMediaKind(work.attachmentMime, next) === kind;
	return enough ? next : next + endOf(work);
}

/** Under its picture: the title somebody gave it, or what it says about itself, or its file name. */
export function labelOf(work: Named & { caption: string | null }): string {
	return endOf(work) ? work.caption || work.attachmentName : work.attachmentName;
}
