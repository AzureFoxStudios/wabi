/**
 * How a file waiting in the composer is described before it is sent (FileUploadPreview.svelte).
 * The words match a sent attachment (design contract §7.19: "PDF · 277.6 KB"), so what is staged
 * reads the same as what will be posted.
 */
import { fileExtLabel, formatFileSize } from '../message/messageItemUtils';

/** What the row's leading square shows: a picture, a player, or the drawn page with its extension. */
export type StagedFileKind = 'image' | 'video' | 'audio' | 'file';

type Described = { name: string; size: number; type: string };

/**
 * A picture or a player needs a preview URL and a type the browser claims to handle. Anything it
 * then fails to draw or play is shown as a plain file (the component passes `failed`).
 */
export function stagedFileKind(file: Pick<Described, 'type'>, hasPreview: boolean, failed = false): StagedFileKind {
	if (!hasPreview || failed) return 'file';
	if (file.type.startsWith('image/')) return 'image';
	if (file.type.startsWith('video/')) return 'video';
	if (file.type.startsWith('audio/')) return 'audio';
	return 'file';
}

/** "PDF · 277.6 KB"; an empty file has no size to state, so it is only "TXT". */
export function stagedFileMeta(file: Pick<Described, 'name' | 'size'>): string {
	return [fileExtLabel(file.name), formatFileSize(file.size)].filter(Boolean).join(' · ');
}

/** Combined size of a selection, shown beside the count once there is more than one file. */
export function stagedTotalSize(files: ReadonlyArray<Pick<Described, 'size'>>): string {
	if (files.length < 2) return '';
	return formatFileSize(files.reduce((sum, file) => sum + (Number.isFinite(file.size) ? file.size : 0), 0));
}
