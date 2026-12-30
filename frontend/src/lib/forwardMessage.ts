/** Forwarding: the content of a message, sent into another room like anything else the person sends. */
import { sendMessage, type SendMessageResult } from './messageStore';
import { filterOutgoing } from './outgoingFilter';
import { messageUnderExperimentalEncryption } from './privacy/contentEgress';
import type { Message } from './socket-types';

/** What belongs to the content. The rest is about the place it was in: its id, what it answered, how it was sealed. */
const CONTENT = ['gifUrl', 'emojiUrl', 'emojiName', 'fileUrl', 'fileName', 'fileSize', 'attachmentStorage', 'smallCopy', 'isSpoiler', 'entities'] as const;

export function forwardedContent(message: Message): { text: string; type: Message['type']; options: Record<string, unknown> } {
	const options: Record<string, unknown> = {};
	for (const field of CONTENT) if (message[field] !== undefined) options[field] = message[field];
	if (message.files?.length) options.files = message.files.map(({ attachmentEncryption: _key, ...file }) => file);
	return { text: message.text ?? '', type: message.type === 'role_gate' ? 'text' : message.type, options };
}

/** A message that arrived sealed stays where it is; the menu says so before anybody gets here. */
export async function forwardMessage(channelId: string, message: Message): Promise<SendMessageResult | { ok: false; reason: 'sealed' | 'blocked'; told?: boolean }> {
	if (messageUnderExperimentalEncryption(message)) return { ok: false, reason: 'sealed' };
	const { text, type, options } = forwardedContent(message);
	const words = filterOutgoing(text);
	if (words === null) return { ok: false, reason: 'blocked', told: true };
	// Marked places are positions in the text as it was.
	if (words !== text) delete options.entities;
	return sendMessage(channelId, words, type, options, { filesFromElsewhere: true });
}
