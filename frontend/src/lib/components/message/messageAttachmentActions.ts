import { get } from 'svelte/store';
import { askChoice } from '$lib/ask';
import { _ } from '$lib/i18n';
import type { FileAttachment, Message } from '$lib/socket';

export type MessageAttachmentActionItem = Pick<
	FileAttachment,
	'fileUrl' | 'fileName' | 'fileSize' | 'attachmentEncryption'
>;

export function getMessageAttachmentActionItems(message: Message): MessageAttachmentActionItem[] {
	const multi = (message.files || [])
		.filter((entry) => Boolean(entry?.fileUrl && entry?.fileName))
		.map((entry) => ({
			fileUrl: entry.fileUrl,
			fileName: entry.fileName,
			fileSize: typeof entry.fileSize === 'number' ? entry.fileSize : 0,
			attachmentEncryption: entry.attachmentEncryption
		}));
	if (multi.length > 0) return multi;
	if (!message.fileUrl || !message.fileName) return [];
	return [
		{
			fileUrl: message.fileUrl,
			fileName: message.fileName,
			fileSize: typeof message.fileSize === 'number' ? message.fileSize : 0,
			attachmentEncryption: message.attachmentEncryption
		}
	];
}

export function countMessageAttachments(message: Message | null): number {
	if (!message) return 0;
	if (Array.isArray(message.files) && message.files.length > 0) {
		return message.files.filter((entry) => Boolean(entry?.fileUrl)).length;
	}
	return message.fileUrl ? 1 : 0;
}

/** Which of a message's files to act on: the only one, one that was picked, or all. */
export async function selectAttachmentActionItems(items: MessageAttachmentActionItem[]): Promise<MessageAttachmentActionItem[] | null> {
	if (items.length <= 1) return items;
	const t = get(_);
	const picked = await askChoice({
		title: t('ask.which_file'), cancel: t('common.cancel'),
		choices: [
			{ value: 'all', label: t('ask.all_files', { values: { count: items.length } }) },
			...items.map((item, index) => ({ value: String(index), label: item.fileName }))
		]
	});
	if (picked === null) return null;
	return picked === 'all' ? items : [items[Number(picked)]];
}

export type AlbumAddOutcome =
	/** Under experimental encryption: albums are server-readable. Nothing was sent. */
	| { status: 'blocked' }
	| { status: 'cancelled' }
	| { status: 'added'; count: number; albumName: string };

/**
 * "Add to album" for a message's attachments. The album index is server-readable: it stores the
 * attachment's file name and the message id. For a message or room under experimental
 * encryption (`keepOnDevice`, from privacy/contentEgress.ts) nothing is resolved or sent, and the
 * caller explains why (ALBUMS_SERVER_READABLE_HINT).
 */
export async function addMessageAttachmentsToAlbum(options: {
	keepOnDevice: boolean;
	messageId: string;
	items: MessageAttachmentActionItem[];
	/** The message is a spoiler: its pictures stay covered in the album. */
	spoiler?: boolean;
	resolveAlbum: () => Promise<{ id: number; name: string } | null>;
	addItem: (
		albumId: number,
		payload: { attachmentUrl: string; attachmentName: string; attachmentSize: number; messageId: string; spoiler?: boolean }
	) => Promise<unknown>;
}): Promise<AlbumAddOutcome> {
	if (options.keepOnDevice) return { status: 'blocked' };
	if (options.items.length === 0) return { status: 'cancelled' };
	const album = await options.resolveAlbum();
	if (!album) return { status: 'cancelled' };
	let count = 0;
	for (const item of options.items) {
		await options.addItem(album.id, {
			attachmentUrl: item.fileUrl,
			attachmentName: item.fileName,
			attachmentSize: item.fileSize,
			messageId: options.messageId,
			...(options.spoiler ? { spoiler: true } : {})
		});
		count += 1;
	}
	return { status: 'added', count, albumName: album.name };
}
