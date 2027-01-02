import { get } from 'svelte/store';
import { addressIsToBlame } from './canKeepKeys';
import { MAX_DEVICES } from './e2eeDevices';
import { _ } from './i18n';

/**
 * Nobody said how a conversation stands. The words are those of whatever got in the way, the server's own among them.
 * `status`: how the request ended, 0 when nothing came back.
 */
export class E2eeUnansweredError extends Error {
	constructor(cause: unknown, readonly status = 0) {
		super(cause instanceof Error ? cause.message : 'The server did not answer.');
		this.name = 'E2eeUnansweredError';
	}
}

/** Somebody else is signed in since it was begun. The view it was for is gone, so nobody is told. */
export class E2eeElsewhereError extends Error {
	constructor() { super('This is for somebody else.'); this.name = 'E2eeElsewhereError'; }
}

/**
 * A send or edit that could not be encrypted, in plain words for a toast. The raw error is
 * logged by the caller and never shown (design contract §7.16): it repeats internal terms such
 * as "E2EE", which member UI never says (§9.2). The causes and words follow the conversation's
 * own copy (dm/dmConversationCopy.ts dmEncryptionError), so a toast and a notice agree.
 */
export function encryptionFailureText(error: unknown, what: 'message' | 'edit'): string {
	const raw = rawWords(error);
	const nothing = what === 'message' ? 'Nothing was sent.' : 'The message was not changed.';
	if (raw.includes('registered account') || raw.includes('sign in with')) return `This account can’t use encryption. Sign in with a registered account. ${nothing}`;
	if (raw.includes('session expired') || raw.includes('sign in again')) return `Your session ended. Sign in again, then try once more. ${nothing}`;
	const unanswered = `Couldn’t check who can read this conversation. ${nothing} Try again.`;
	if (error instanceof E2eeUnansweredError) return unanswered;
	if (raw.includes('webcrypto') && addressIsToBlame()) return get(_)(what === 'message' ? 'messages.no_crypto_send' : 'messages.no_crypto_edit');
	if (raw.includes('webcrypto') || raw.includes('persist') || raw.includes('key material')) return `This browser can’t keep encryption keys. Try another browser, or leave private browsing. ${nothing}`;
	if (raw.includes('missing') && raw.includes('device')) return `Some devices aren’t ready yet: everyone needs an updated Wabi first. ${nothing}`;
	if (raw.includes('active devices')) return get(_)(what === 'message' ? 'device_keys.full_send' : 'device_keys.full_edit', { values: { count: MAX_DEVICES } });
	if (raw.includes('has to start again')) return get(_)(what === 'message' ? 'messages.again_send' : 'messages.again_edit');
	if (raw.includes('conversation is opened') && what === 'message') return get(_)('messages.open_first_send');
	if (raw.includes('pending')) return `Encryption pending: waiting for everyone's devices. ${nothing} You can choose to send server-readable instead.`;
	if (raw.includes('confirm server-readable')) return `Confirm server-readable for your account first. ${nothing}`;
	if (raw.includes('changed identity keys') || raw.includes('require verification') || raw.includes('needs verification')) {
		return `A device in this conversation changed. ${nothing} Review the participant devices, then update the keys.`;
	}
	// A key that could not be fetched or renewed, because the line dropped.
	if (/request failed|failed to fetch|networkerror|load failed|timed out|json/.test(raw)) return unanswered;
	return what === 'message'
		? `This message couldn’t be sent with experimental encryption. ${nothing}`
		: `This edit couldn’t be saved with experimental encryption. ${nothing}`;
}

function rawWords(error: unknown): string {
	return (error instanceof Error ? error.message : typeof error === 'string' ? error : '').toLowerCase();
}

/**
 * This device has no key, and asking again changes nothing: the account has as many devices as it may,
 * or this browser keeps no keys. A line that dropped is not that.
 */
export function deviceGetsNoKey(error: unknown): boolean {
	const raw = rawWords(error);
	return ['active devices', 'webcrypto', 'persist', 'key material'].some((words) => raw.includes(words));
}
