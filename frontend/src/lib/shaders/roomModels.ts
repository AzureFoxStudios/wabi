/** The models of a room that are here already: nothing is asked for. What is covered or encrypted is not named. */
import { get } from 'svelte/store';
import { channels } from '$lib/channelStore';
import { isEncryptedAttachment } from '$lib/components/message/messageItemUtils';
import { plainUploadUrl } from '$lib/fileLinks/uploadLinks';
import { mediaUrl } from '$lib/mediaUrl';
import { channelMessages } from '$lib/messageStore';
import { modelFamily } from '$lib/modelAttachmentPolicy';
import { isCovered } from '$lib/spoilers';
import type { Beside } from './shaderFile';

const MOST = 12;

/** The newest first, without those in `known`. */
export function modelsInRoom(room: string, known: readonly Beside[] = []): Beside[] {
	const all = get(channels).find(({ id }) => id === room)?.forceSpoiler === true, covered = get(isCovered), out: Beside[] = [], there = new Set(known.map(({ src }) => src));
	for (const message of [...(get(channelMessages)[room] ?? [])].reverse()) {
		if (message.isDeleted || message.deliveryState || message.attachmentEncryption || covered(message.id, message.isSpoiler === true, all)) continue;
		for (const file of message.files?.length ? message.files : [message]) {
			if (!file.fileUrl || !file.fileName || modelFamily(file.fileName) !== 'mesh' || isEncryptedAttachment(file)) continue;
			const src = plainUploadUrl(mediaUrl(file.fileUrl));
			if (there.has(src)) continue;
			there.add(src);
			out.push({ src, name: file.fileName });
			if (out.length === MOST) return out;
		}
	}
	return out;
}
