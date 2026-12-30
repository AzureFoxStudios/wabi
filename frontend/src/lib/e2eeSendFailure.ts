/**
 * A send or edit that could not be encrypted, in plain words for a toast. The raw error is
 * logged by the caller and never shown (design contract §7.16): it repeats internal terms such
 * as "E2EE", which member UI never says (§9.2). The causes and words follow the conversation's
 * own copy (dm/dmConversationCopy.ts dmEncryptionError), so a toast and a notice agree.
 */
export function encryptionFailureText(error: unknown, what: 'message' | 'edit'): string {
	const raw = (error instanceof Error ? error.message : typeof error === 'string' ? error : '').toLowerCase();
	const nothing = what === 'message' ? 'Nothing was sent.' : 'The message was not changed.';
	if (raw.includes('not opened here')) return `This device can’t open this message, so it can’t edit it either. ${nothing}`;
	if (raw.includes('registered account') || raw.includes('sign in with')) return `This account can’t use encryption. Sign in with a registered account. ${nothing}`;
	if (raw.includes('session expired') || raw.includes('sign in again')) return `Your session ended. Sign in again, then try once more. ${nothing}`;
	if (raw.includes('webcrypto') || raw.includes('persist') || raw.includes('key material')) return `This browser can’t keep encryption keys. Try another browser, or leave private browsing. ${nothing}`;
	if (raw.includes('missing') && raw.includes('device')) return `Some devices aren’t ready yet: everyone needs an updated Wabi first. ${nothing}`;
	if (raw.includes('pending')) return `Encryption pending: waiting for everyone's devices. ${nothing} You can choose to send server-readable instead.`;
	if (raw.includes('confirm server-readable')) return `Confirm server-readable for your account first. ${nothing}`;
	if (raw.includes('changed identity keys') || raw.includes('require verification') || raw.includes('needs verification')) {
		return `A device in this conversation changed. ${nothing} Review the participant devices, then update the keys.`;
	}
	return what === 'message'
		? `This message couldn’t be sent with experimental encryption. ${nothing}`
		: `This edit couldn’t be saved with experimental encryption. ${nothing}`;
}
