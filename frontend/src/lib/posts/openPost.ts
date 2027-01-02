/** Opens a message in the Reader as the post it is: its own title, who wrote it and when, and its pictures. */
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import type { FileAttachment, Message } from '$lib/socket';
import { openReaderPost } from '$lib/readerWorkspace';
import type { KeepReason } from '$lib/privacy/contentEgress';
import { resolveAttachmentUrl } from '$lib/privacy/remoteMedia';
import { plainUploadUrl, smallUrl } from '$lib/fileLinks/uploadLinks';
import { isEncryptedAttachment, isImage } from '$lib/components/message/messageItemUtils';
import { quotedWords } from '$lib/messageQuote';
import { pictureWords, readPost } from './postParts';

export interface PostPicture {
	name: string;
	/** The address without a link, for the viewer. */
	url: string;
	/** What to show in the page: the small copy when there is one. */
	shown: string;
	alt: string;
	width?: number;
	height?: number;
}

/** The files of a message as pictures, or null when one of them is something else. */
export function postPictures(message: Message): PostPicture[] | null {
	const files: Pick<FileAttachment, 'fileUrl' | 'fileName' | 'smallCopy' | 'attachmentEncryption'>[] =
		message.files?.length ? message.files : message.fileUrl ? [message as FileAttachment] : [];
	const pictures: PostPicture[] = [];
	for (const file of files) {
		if (!file.fileUrl || !isImage(file.fileName) || isEncryptedAttachment(file as FileAttachment)) return null;
		const { url } = resolveAttachmentUrl(file.fileUrl);
		const size = file.smallCopy as { width?: number; height?: number } | undefined;
		pictures.push({
			name: file.fileName, url: plainUploadUrl(url), shown: size ? smallUrl(url) : url, alt: pictureWords(file.fileName),
			...(size?.width && size?.height ? { width: size.width, height: size.height } : {})
		});
	}
	return pictures;
}

/** The words of a message with files. An upload without words says "Shared: name" by itself. */
export function postWords(message: Message, text: string): string {
	if (message.files?.length ? text === `Shared ${message.files.length} files` : text === `Shared: ${message.fileName}`) return '';
	return text;
}

export function openPostInReader(message: Message, text: string, room: { id: string; label: string; kind?: string }, options: { keepReason?: KeepReason | null; pictures?: readonly PostPicture[] } = {}): void {
	const say = get(_);
	const madeUp = (place: string) => place
		? say('lmp.reader_title_ctx', { values: { user: message.user, context: place } })
		: say('lmp.reader_title', { values: { user: message.user } });
	// The stored name of a direct chat is "DM with …" as its first writer sees it, and a group is no #room.
	const place = room.kind === 'dm' ? '' : room.kind === 'group' ? room.label.replace(/^#/, '') : room.label;
	openReaderPost({
		title: quotedWords(readPost(text).title) || madeUp(place),
		// Notes, bookmarks and the place in the text were saved under this name before posts had their own title.
		// A place counts the paragraphs, so one from before then can be a few of them off.
		keyTitle: madeUp(room.label),
		content: text,
		messageId: String(message.id),
		remoteMedia: !options.keepReason,
		post: {
			author: message.user, at: Number(new Date(message.timestamp)), roomId: room.id, room: place, messageId: String(message.id),
			...(options.keepReason ? { kept: options.keepReason } : {}),
			pictures: [...(options.pictures ?? [])]
		}
	});
}
