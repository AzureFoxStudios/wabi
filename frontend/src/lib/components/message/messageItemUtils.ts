import type { FileAttachment, Message } from '$lib/socket';
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { isModelAttachmentFile } from '$lib/modelAttachmentPolicy';

export type AlbumAnnouncement = { name: string; kind: 'opened' | 'shared' };

export function parseAlbumAnnouncement(text?: string): AlbumAnnouncement | null {
	const normalized = text?.trim();
	if (!normalized) return null;
	const openedMatch = normalized.match(/^Opened album "(.+?)"/i);
	if (openedMatch?.[1]) return { name: openedMatch[1], kind: 'opened' };
	const sharedMatch = normalized.match(/^Shared \d+ photos in album "(.+?)"/i);
	if (sharedMatch?.[1]) return { name: sharedMatch[1], kind: 'shared' };
	return null;
}

/** What the card of a shared album says: its state in a word, and what can be done with it. */
export function albumCardWords(
	t: (key: string, options?: { values: { count: number } }) => string,
	card: { deleted: boolean; uploading: boolean; count: number }
): { state: string; help: string } {
	if (card.deleted) return { state: t('message_content.album_deleted_status'), help: t('message_content.album_deleted_support') };
	if (card.uploading) return { state: t('message_content.album_uploading_status'), help: t('message_content.album_uploading_support') };
	if (card.count > 0) return { state: t('message_content.album_items_count', { values: { count: card.count } }), help: t('message_content.album_open_browse') };
	return { state: t('message_content.album_empty_status'), help: t('message_content.album_empty_support') };
}

export function isLocalDirectionsMessage(message: Message): boolean {
	return message.userId === 'local-directions' && message.localCard?.kind === 'directions';
}

export function getDirectionsMeta(message: Message) {
	return message.localCard?.kind === 'directions' ? message.localCard : null;
}

export function formatDirectionsExpiry(expiresAt?: number): string {
	if (!expiresAt) return 'Temporary';
	const remainingMs = Math.max(0, expiresAt - Date.now());
	const remainingMinutes = Math.max(1, Math.ceil(remainingMs / 60000));
	return `Temporary | expires in ${remainingMinutes} min`;
}

export function parseRoleGateText(text: string): { title: string; description: string } {
	const normalized = (text || '').trim();
	if (!normalized) return { title: get(_)('messages.role_gate.title'), description: '' };
	const [firstLine, ...rest] = normalized.split('\n');
	return {
		title: firstLine.trim() || get(_)('messages.role_gate.title'),
		description: rest.join('\n').trim()
	};
}

export function isImage(fileName?: string): boolean {
	if (!fileName) return false;
	const ext = fileName.toLowerCase().split('.').pop() || '';
	return ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'svg', 'webp'].includes(ext);
}

export function isVideo(fileName?: string): boolean {
	if (!fileName) return false;
	const ext = fileName.toLowerCase().split('.').pop() || '';
	return ['mp4', 'mov', 'avi', 'mkv', 'flv', 'webm', 'm4v'].includes(ext);
}

export function isAudio(fileName?: string): boolean {
	if (!fileName) return false;
	const ext = fileName.toLowerCase().split('.').pop() || '';
	return ['mp3', 'wav', 'ogg', 'weba', 'flac', 'm4a', 'aac', 'wma'].includes(ext);
}

export function getMediaMimeType(fileName?: string): string | null {
	if (!fileName) return null;
	const ext = fileName.toLowerCase().split('.').pop() || '';
	const mimeByExtension: Record<string, string> = {
		mp3: 'audio/mpeg',
		wav: 'audio/wav',
		ogg: 'audio/ogg',
		weba: 'audio/webm',
		flac: 'audio/flac',
		m4a: 'audio/mp4',
		aac: 'audio/aac',
		wma: 'audio/x-ms-wma',
		mp4: 'video/mp4',
		webm: 'video/webm',
		mov: 'video/quicktime',
		avi: 'video/x-msvideo',
		mkv: 'video/x-matroska',
		flv: 'video/x-flv',
		wmv: 'video/x-ms-wmv',
		m4v: 'video/x-m4v'
	};
	return mimeByExtension[ext] || null;
}

export function isModelFile(fileName?: string): boolean {
	return isModelAttachmentFile(fileName);
}

export function isZipFile(fileName?: string): boolean {
	return Boolean(fileName?.toLowerCase().endsWith('.zip'));
}

export function isEncryptedAttachment(attachment: { attachmentEncryption?: { scheme: 'dm-e2ee-v1'; iv: string } }): boolean {
	return attachment?.attachmentEncryption?.scheme === 'dm-e2ee-v1' && !!attachment?.attachmentEncryption?.iv;
}

/**
 * Encrypted attachments are stored as `e2ee-*.wabi`, so extension checks can
 * never recognise an image — the real type lives in the metadata, which rides
 * on the message for exactly this reason.
 */
export function isEncryptedImageAttachment(attachment: {
	attachmentEncryption?: { scheme?: string; iv?: string; mimeType?: string | null } | null;
}): boolean {
	const encryption = attachment?.attachmentEncryption;
	return (
		!!encryption &&
		encryption.scheme === 'dm-e2ee-v1' &&
		!!encryption.iv &&
		!!encryption.mimeType?.toLowerCase().startsWith('image/')
	);
}

/** The name of the cover over one picture or film of a message. */
export const attachmentCover = (messageId: string, file: { fileUrl?: string }): string => `${messageId}/${file.fileUrl}`;

/** In a covered message each picture and each film has a plate of its own (MediaCover.svelte). Any other file waits with the message. */
export function hasOwnCover(file: Partial<FileAttachment>, kept: boolean): boolean {
	if (isEncryptedAttachment(file)) return isEncryptedImageAttachment(file);
	return isImage(file.fileName) || (!kept && isVideo(file.fileName));
}

/** Everything a message of files could draw or ask about: its list, and its own file, which may have another name than the same one in the list. */
export function filesOf<File extends Partial<FileAttachment>>(message: Partial<FileAttachment> & { files?: (File | null | undefined)[] }): Partial<FileAttachment>[] {
	const files = (message.files ?? []).filter((file): file is File => Boolean(file));
	return files.length === 0 || (message.fileUrl && (message.fileName || !files.some((file) => file.fileUrl === message.fileUrl))) ? [message, ...files] : files;
}

/**
 * The addresses of a message's files that the gate for other servers has to ask about (RemoteMediaGate.svelte),
 * as `remoteAttachmentUrls` reads them: everything that could be drawn, its own file as well as its list,
 * whichever of the two is drawn. `waits` says which has a cover of its own that is still closed: the gate would
 * print its address, and behind its cover it loads nothing. An album draws its files without covers.
 */
export function filesToAskFor<File extends Partial<FileAttachment>>(
	message: Partial<FileAttachment> & { files?: (File | null | undefined)[] },
	isAlbum: boolean,
	waits: (file: Partial<FileAttachment>) => boolean
): { fileUrl?: string; files: (File | null | undefined)[] } {
	const asks = (file: Partial<FileAttachment> | null | undefined) => isAlbum || !file || !waits(file);
	return { fileUrl: asks(message) ? message.fileUrl : undefined, files: (message.files ?? []).filter(asks) };
}

export function getFileIcon(fileName?: string): string {
	if (!fileName) return '📎';
	const ext = fileName.toLowerCase().split('.').pop() || '';
	const iconMap: Record<string, string> = {
		jpg: '🖼️', jpeg: '🖼️', png: '🖼️', gif: '🖼️', bmp: '🖼️', svg: '🖼️', webp: '🖼️',
		mp4: '🎬', mov: '🎬', avi: '🎬', mkv: '🎬', webm: '🎬', flv: '🎬',
		mp3: '🎵', wav: '🎵', ogg: '🎵', flac: '🎵',
		pdf: '📄', doc: '📝', docx: '📝', txt: '📝', rtf: '📝',
		xls: '📊', xlsx: '📊', csv: '📊',
		ppt: '📽️', pptx: '📽️',
		zip: '📦', rar: '📦', '7z': '📦', tar: '📦', gz: '📦',
		js: '💻', ts: '💻', py: '💻', java: '💻', cpp: '💻', c: '💻', cs: '💻', html: '💻', css: '💻', json: '💻',
		blend: '🎨', fbx: '🎨', obj: '🎨', stl: '🎨', glb: '🧊', gltf: '🧊', dxf: '📐', dwg: '📐', step: '📐', stp: '📐', iges: '📐', igs: '📐', '3mf': '📐', pmx: '🧍', pmd: '🧍', psd: '🎨', ai: '🎨', sketch: '🎨'
	};
	return iconMap[ext] || '📎';
}

/** Short mono label for a file: its extension in capitals ("PDF", "BLEND"), or FILE when it has none. */
export function fileExtLabel(fileName?: string): string {
	const ext = fileName?.includes('.') ? fileName.split('.').pop() || '' : '';
	return /^[a-z0-9]{1,5}$/i.test(ext) ? ext.toUpperCase() : 'FILE';
}

export function formatFileSize(bytes?: number): string {
	if (!bytes) return '';
	if (bytes < 1024) return bytes + ' B';
	if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
	return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

export function getMediaType(url: string): 'image' | 'video' | 'audio' | 'model' | null {
	try {
		const pathname = new URL(url).pathname.toLowerCase();
		if (/\.(jpg|jpeg|png|gif|webp|bmp|svg)(\?|#|$)/i.test(pathname)) return 'image';
		if (/\.(mp4|webm|mov|avi|mkv|flv|wmv|m4v)(\?|#|$)/i.test(pathname)) return 'video';
		if (/\.(mp3|wav|ogg|weba|webm|m4a|flac|aac|wma)(\?|#|$)/i.test(pathname)) return 'audio';
		if (isModelAttachmentFile(pathname)) return 'model';
	} catch {
		return null;
	}
	return null;
}

export function isYouTubeUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		const hostname = parsed.hostname.toLowerCase();
		return hostname === 'youtube.com' || hostname.endsWith('.youtube.com') || hostname === 'youtu.be';
	} catch {
		return false;
	}
}

/**
 * The addresses in a message, each once. What only surrounds an address is not part of it: the end of a
 * markdown link, a closing bracket without its opening one, and the punctuation of the sentence.
 */
export function extractUrls(text: string): string[] {
	const found = text.match(/https?:\/\/(?:(?!\]\()[^\s<>"])+/gi) || [];
	return [...new Set(found.map(withoutTrailingMarks))];
}

function withoutTrailingMarks(url: string): string {
	// Counted once: a message can end in very many brackets.
	const count = (mark: string) => url.split(mark).length - 1;
	const extra = { ')': count(')') - count('('), ']': count(']') - count('[') };
	let end = url.length;
	for (; ; end--) {
		const last = url[end - 1];
		if (last === ')' || last === ']') {
			if (extra[last] <= 0) break;
			extra[last]--;
		} else if (!/[.,;:!?'*~|`]/.test(last)) break;
	}
	return url.slice(0, end);
}
