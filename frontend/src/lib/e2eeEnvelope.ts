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
export const isE2eeRead = (message: object): boolean => E2EE_READ in message;

type ReadRecord = { envelope: string; fields: Record<string, unknown> };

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
