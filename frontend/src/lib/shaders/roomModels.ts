/** The models of a room that are here already: nothing is asked for. What is covered or encrypted is not named. */
import { derived } from 'svelte/store';
import { channels } from '$lib/channelStore';
import { isEncryptedAttachment } from '$lib/components/message/messageItemUtils';
import { plainUploadUrl } from '$lib/fileLinks/uploadLinks';
import { channelMessages } from '$lib/messageStore';
import { modelFamily } from '$lib/modelAttachmentPolicy';
import { resolveAttachmentUrl } from '$lib/privacy/remoteMedia';
import { isCovered } from '$lib/spoilers';
import type { Beside } from './shaderFile';

const MOST = 12;

/** The address of a model on this server; one from elsewhere is not offered, for nothing may call another site. */
export function modelHere(fileUrl: string): string | null {
	const { url, local } = resolveAttachmentUrl(fileUrl);
	return url && local ? plainUploadUrl(url) : null;
}

/** The newest first, without those in `known`. `used`, which a shader lies on now, stays in the list while newer ones come. */
export const modelsInRoom = derived([channels, channelMessages, isCovered], ([$channels, $messages, covered]) => (room: string, known: readonly Beside[] = [], used = ''): Beside[] => {
	const all = $channels.find(({ id }) => id === room)?.forceSpoiler === true, out: Beside[] = [], there = new Set(known.map(({ src }) => src));
	const messages = $messages[room] ?? [], full = () => out.length >= MOST && (!used || there.has(used));
	for (let at = messages.length - 1; at >= 0 && !full(); at--) {
		const message = messages[at];
		if (message.isDeleted || message.deliveryState || message.attachmentEncryption || covered(message.id, message.isSpoiler === true, all)) continue;
		for (const file of message.files?.length ? message.files : [message]) {
			if (!file.fileUrl || !file.fileName || modelFamily(file.fileName) !== 'mesh' || isEncryptedAttachment(file)) continue;
			const src = modelHere(file.fileUrl);
			if (!src || there.has(src) || (out.length >= MOST && src !== used)) continue;
			there.add(src);
			out.push({ src, name: file.fileName });
		}
	}
	return out;
});
