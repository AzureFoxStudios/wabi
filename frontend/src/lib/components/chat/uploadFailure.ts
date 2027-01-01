import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { MediaAlbumApiError } from '$lib/api';
import { lineFailed } from '$lib/channelMembership';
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

/** The pictures were on their way into an album, and the chat is encrypted by now: the server can read its albums, so there are none there. */
export class NoAlbumHereError extends Error {
	/** `stillIn`: the name of the album that some of them are still in, because they could not be taken out again. */
	constructor(readonly stillIn?: string) {
		super('An encrypted chat has no albums');
		this.name = 'NoAlbumHereError';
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

/** The album they were meant for was deleted meanwhile. */
export const albumIsGone = (error: unknown): boolean => error instanceof MediaAlbumApiError && error.status === 404;

/** Nobody said no: the line was dead the whole time, or something in front of Wabi spoke for it. */
const unanswered = (error: unknown): boolean =>
	lineFailed(error) || [408, 502, 503, 504].includes((error as { status?: number } | null)?.status ?? 0);

/** Why files did not go up, in words for a toast. The error itself is logged by the caller, never shown. */
export function uploadFailureText(error: unknown): string {
	if (error instanceof FileNotSealedError) return encryptionFailureText(error.why, 'message');
	if (error instanceof NoAlbumHereError) return error.stillIn === undefined ? get(_)('chat_composer.encrypted_meanwhile') : get(_)('chat_composer.album_still_open', { values: { album: error.stillIn } });
	if (error instanceof UploadRefusedError) return refusalReason(error.answer) ?? error.message;
	if (albumIsGone(error)) return get(_)('chat_composer.album_gone');
	return get(_)(unanswered(error) ? 'chat_composer.upload_no_answer' : 'chat_composer.upload_failed');
}
