import { guessGalleryMediaKind } from './galleryFilter';

/**
 * What a work is called. It starts out as the name of its file, and becomes a title once somebody
 * gives it one. The end of a file name is only kept where Wabi needs it to know what the file is.
 */
type Named = { attachmentName: string; attachmentMime: string | null };

const END = /\.[a-z0-9]{2,5}$/i;
/** Only an end that says what the file really is: a picture somebody calls "Poster.pdf" has none. */
const endOf = (work: Named) => {
	const said = guessGalleryMediaKind(null, work.attachmentName);
	return said === 'unknown' || said !== guessGalleryMediaKind(work.attachmentMime, work.attachmentName) ? '' : (END.exec(work.attachmentName)?.[0] ?? '');
};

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
	// Whoever types the end as well gets it once.
	const end = endOf(work);
	return enough || next.toLowerCase().endsWith(end.toLowerCase()) ? next : next + end;
}

/** Under its picture: the title somebody gave it, or what it says about itself, or its file name. */
export function labelOf(work: Named & { caption: string | null }): string {
	return endOf(work) ? work.caption || work.attachmentName : work.attachmentName;
}

/** The name for a copy on somebody's device: a title may have lost the end of the file name, and the stored file still has it. */
export function fileNameOf(work: Named & { attachmentUrl: string }): string {
	if (endOf(work)) return work.attachmentName;
	const end = END.exec(work.attachmentUrl.replace(/[?#].*$/, ''))?.[0] ?? '';
	return work.attachmentName.toLowerCase().endsWith(end.toLowerCase()) ? work.attachmentName : work.attachmentName + end;
}
