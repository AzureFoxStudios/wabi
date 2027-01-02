/** Forwarding: the content of a message, sent into another room like anything else the person sends. */
import { pickedAfter } from './chatEnhancements';
import { carriesFiles, sendMessage, type SendMessageResult } from './messageStore';
import { filterOutgoing } from './outgoingFilter';
import { pollsQuoted } from './polls/quote';
import { messageUnderExperimentalEncryption } from './privacy/contentEgress';
import type { Message } from './socket-types';
import { enterToWrite, keepsNoFiles } from './writeElsewhere';

/** What belongs to the content. The rest is about the place it was in: its id, what it answered, how it was sealed. */
const CONTENT = ['gifUrl', 'emojiUrl', 'emojiName', 'fileUrl', 'fileName', 'fileSize', 'attachmentStorage', 'smallCopy', 'isSpoiler', 'entities'] as const;

export function forwardedContent(message: Message): { text: string; type: Message['type']; options: Record<string, unknown> } {
	const options: Record<string, unknown> = {};
	for (const field of CONTENT) if (message[field] !== undefined) options[field] = message[field];
	if (message.files?.length) options.files = message.files.map(({ attachmentEncryption: _key, ...file }) => file);
	const { text, pieces } = pollsQuoted(message.text ?? '');
	if (pieces.length && message.entities) options.entities = pickedAfter(message.entities, pieces);
	return { text, type: message.type === 'role_gate' ? 'text' : message.type, options };
}

/** A message that arrived sealed stays where it is; the menu says so before anybody gets here. `covered`: the room it is in hides everything. */
export async function forwardMessage(
	channelId: string, message: Message, covered = false
): Promise<SendMessageResult | { ok: false; reason: 'sealed' | 'blocked' | 'closed'; told?: boolean }> {
	if (messageUnderExperimentalEncryption(message)) return { ok: false, reason: 'sealed' };
	const { text, type, options } = forwardedContent(message);
	if (carriesFiles(options) && keepsNoFiles(channelId)) return { ok: false, reason: 'live' };
	if (covered) options.isSpoiler = true;
	const words = filterOutgoing(text);
	if (words === null) return { ok: false, reason: 'blocked', told: true };
	// Marked places are positions in the text as it was.
	if (words !== text) delete options.entities;
	if (!(await enterToWrite(channelId))) return { ok: false, reason: 'closed' };
	return sendMessage(channelId, words, type, options, { filesFromElsewhere: true });
}
