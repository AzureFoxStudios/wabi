/** The wire prefix of an experimental-encryption message envelope (e2ee.ts). Dependency-free. */
export const E2EE_MESSAGE_PREFIX = 'wabi-e2ee-v1:';

/**
 * Set on a message only by THIS client: when it decrypted (or failed to decrypt) an envelope it
 * received (e2ee.ts prepareIncomingE2eeMessage), or sent/edited one itself (messageStore). A
 * symbol key cannot come from the wire (JSON has no symbols), so a sender cannot claim it by
 * setting `encrypted: true` on a plaintext message; object spreads keep it.
 */
export const E2EE_OBSERVED: unique symbol = Symbol('wabi.e2eeObserved');

export function markE2eeObserved<T extends object>(message: T): T {
	(message as Record<symbol, unknown>)[E2EE_OBSERVED] = true;
	return message;
}

/**
 * True while a message's text is still the raw envelope: received, but not yet decrypted. The
 * renderer shows a placeholder for it, never the envelope.
 */
export function isE2eeEnvelopeText(text: unknown): boolean {
	return typeof text === 'string' && text.startsWith(E2EE_MESSAGE_PREFIX);
}

/** An envelope, and not words that somebody began like one. */
export function isE2eeEnvelope(text: string): boolean {
	if (!isE2eeEnvelopeText(text)) return false;
	try { return JSON.parse(text.slice(E2EE_MESSAGE_PREFIX.length))?.constructor === Object; } catch { return false; }
}

export function isE2eeObserved(message: unknown): boolean {
	return Boolean(message && typeof message === 'object' && (message as Record<symbol, unknown>)[E2EE_OBSERVED] === true);
}

/**
 * What this client already read out of one envelope: the envelope text it came from and the
 * fields decryption (or the sender's own draft) supplied. Kept under a symbol for the same reason
 * as E2EE_OBSERVED: the wire cannot set it.
 *
 * The server always sends the envelope. Without this, every history reload, rejoin or echo put the
 * envelope text back over a message that was already readable, and it stayed on screen until it
 * had been decrypted again.
 */
export const E2EE_READ: unique symbol = Symbol('wabi.e2eeRead');

/** This client read the message; false for one it could not open. */
export const isE2eeRead = (message: object): boolean => (message as Record<symbol, unknown>)[E2EE_READ] !== undefined;

type ReadRecord = { envelope: string; fields: Record<string, unknown> };

/** The text of a message as the server has it: its envelope where it is sealed, also when the row shows what was in it. */
export const wireTextOf = (message: { text?: unknown }): string =>
	isE2eeEnvelopeText(message.text) ? String(message.text) : ((message as Record<symbol, unknown>)[E2EE_READ] as ReadRecord | undefined)?.envelope ?? String(message.text ?? '');

/** For which members of a group an envelope was sealed (its membership revision). */
export function sealedForGroup(wireText: string): string | undefined {
	try { return JSON.parse(wireText.slice(E2EE_MESSAGE_PREFIX.length)).membershipRevision; } catch { return undefined; }
}

/** What an envelope holds beside the words and the kind of the message: one list, for sealing and for opening. */
const SEALED_FIELDS = ['replyTo', 'gifUrl', 'emojiUrl', 'emojiName', 'fileUrl', 'fileName', 'fileSize', 'files', 'attachmentEncryption', 'attachmentStorage', 'smallCopy', 'isSpoiler', 'entities'];
export function sealedFields(from: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(SEALED_FIELDS.filter((key) => from[key] !== undefined).map((key) => [key, from[key]]));
}

/**
 * What an edit seals again beside the new words. The server keeps only the new envelope and shows no
 * files beside one, and the keys of the files are in the old envelope. So it comes from what this device
 * has read. A message from before the encryption has no envelope: there the row is what everybody sees.
 * Marked places are left out: they were positions in the old words.
 * Null for a message this device has not opened, because then it cannot know what would be lost.
 */
export function sealedBesideWords(message: { text?: unknown; type?: unknown } | undefined): { type: string; options: Record<string, unknown> } | null {
	const record = (message as Record<symbol, unknown> | undefined)?.[E2EE_READ] as ReadRecord | undefined;
	if (!message || isE2eeEnvelopeText(message.text) || (!record && isE2eeObserved(message))) return null;
	const { entities: _places, ...options } = sealedFields(record?.fields ?? message as Record<string, unknown>);
	return { type: String(record?.fields.type ?? message.type ?? 'text'), options };
}

/** For a version of the message that this device cannot open: what it read of an earlier one says nothing about it. */
export function forgetE2eeRead<T extends object>(message: T): T {
	delete (message as Record<symbol, unknown>)[E2EE_READ];
	return message;
}

export function rememberE2eeRead<T extends object>(message: T, envelope: string, fields: Record<string, unknown>): T {
	if (isE2eeEnvelopeText(envelope)) (message as Record<symbol, unknown>)[E2EE_READ] = { envelope, fields } satisfies ReadRecord;
	return message;
}

/**
 * `incoming` is a server copy of a message this client holds as `previous`. If it carries the
 * exact envelope `previous` was read from, return it with the readable fields put back; a
 * different envelope (an edit) or an unread message is returned as it came, to be decrypted.
 */
export function keepE2eeRead<T extends object>(previous: unknown, incoming: T): T {
	const record = previous && typeof previous === 'object'
		? (previous as Record<symbol, unknown>)[E2EE_READ] as ReadRecord | undefined
		: undefined;
	if (!record || (incoming as { text?: unknown }).text !== record.envelope) return incoming;
	const kept = { ...incoming, ...record.fields } as T;
	(kept as Record<symbol, unknown>)[E2EE_READ] = record;
	return markE2eeObserved(kept);
}
