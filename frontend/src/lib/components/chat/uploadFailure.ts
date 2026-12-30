import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { E2eeUnansweredError, encryptionFailureText } from '$lib/e2eeSendFailure';
import { refusalReason } from '$lib/limitRefusal';
import { UploadRefusedError } from './uploadResumable';

/** A file that stayed here: it could not be encrypted, or nobody knew whether it has to be. */
export class FileNotSealedError extends Error {
	constructor(readonly why: unknown) {
		super('The file was not encrypted');
		this.name = 'FileNotSealedError';
	}
}

/**
 * A readable file for a conversation the server knows as encrypted, or as waiting for it: this device
 * asked before that changed. The server's sentence is for old apps and tells the reader to get a newer one.
 */
export function readableFileRefused(error: unknown): unknown {
	return error instanceof UploadRefusedError && /encryption/i.test(error.message)
		? new FileNotSealedError(new E2eeUnansweredError(error))
		: error;
}

/** Why files did not go up, in words for a toast. The error itself is logged by the caller, never shown. */
export function uploadFailureText(error: unknown): string {
	if (error instanceof FileNotSealedError) return encryptionFailureText(error.why, 'message');
	if (error instanceof UploadRefusedError) return refusalReason(error.answer) ?? error.message;
	return get(_)('chat_composer.upload_failed');
}
