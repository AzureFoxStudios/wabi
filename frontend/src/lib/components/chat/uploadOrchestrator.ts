import { get } from 'svelte/store';
import type { MessageEntity } from '$lib/socket';
import { checkMediaAlbum, createMediaAlbum, listMediaAlbums, type MediaAlbumScopeType } from '$lib/api';
import { getAuthToken, getStoredDbUserId } from '$lib/authSession';
import { composerDraftRealm } from '$lib/composerDraftState';
import { encryptAttachmentForChannel, type E2eeAttachmentMeta, type SealedAttachment } from '$lib/e2ee';
import { E2eeUnansweredError } from '$lib/e2eeSendFailure';
import { shouldAttemptE2eeForChannelType } from '$lib/e2eeChannelPolicy';
import {
	uploadFileResumable,
	type AttachmentStorageMetadata,
	type UploadInMemory,
	type UploadVideoCompressionMetadata
} from './uploadResumable';
import { addSmallCopy } from './smallCopy';
import { albumIsGone, FileNotSealedError, readableFileRefused } from './uploadFailure';
import { albumUploads, answered, type Arrived } from '../media-albums/albumUploads';
import { photoPlaceOut, withoutPlace } from '$lib/privacy/photoPlace';
import type { SmallCopyMeta } from '../../../../../packages/wabi-protocol/src';

export type UploadedFileRecord = {
	fileUrl: string;
	fileName: string;
	fileSize: number;
	mimeType?: string | null;
	attachmentStorage?: AttachmentStorageMetadata;
	attachmentEncryption?: E2eeAttachmentMeta;
	smallCopy?: SmallCopyMeta;
};

/** The keys of small copies travel in the encrypted message, which has a limit (256 KB): with more files than this, none get one. */
const MOST_SEALED_COPIES = 100;

/** A file that is on the server, though the message it went up for may never have been sent. */
interface Up extends Arrived {
	upload: UploadedFileRecord & { mimeType: string | null };
	/** Server, account and room it went up for, and whether its place was taken out first. */
	place: string;
	/** With its small copy, if it gets one. */
	whole: boolean;
	/** The albums that were asked to take it in, each with the caption and the cover it lies there with. Null: nobody heard whether it does. */
	albums: Map<number, string | null>;
	/** The new album that was asked for. Without an `id` nobody heard whether it was made. */
	album?: { name: string; id?: number };
}
/** By the file as it was chosen. Another press of send goes on from here: on a weak line everything else would go up twice. */
const upAlready = new WeakMap<File, Up>();
/** A file that was sealed and is not up yet, and how far it got. In memory only, until it is up or the chat has another key. */
const sealedAlready = new WeakMap<File, { place: string; sealed: SealedAttachment; upload: UploadInMemory }>();
const intoAlbum = albumUploads();

/** A new album for these files, or the one an earlier try with them has made. */
async function newAlbum(token: string, scopeType: MediaAlbumScopeType, scopeId: string, name: string, suggested: boolean, up: Up[]): Promise<{ id: number; name: string }> {
	const me = getStoredDbUserId();
	const find = async (wanted: Up['album']) => (await listMediaAlbums(token, scopeType, scopeId, 200))
		.find((album) => wanted.id === undefined ? album.name === wanted.name && album.itemCount === 0 && album.createdBy === me : album.id === wanted.id);
	const asked = up.find((one) => one.album?.name === name)?.album
		// Nobody heard whether that one was made. The suggested name follows the words, so it can be another one by now.
		// A name that somebody typed means an album of that name.
		?? (suggested ? up.find((one) => one.album && one.album.id === undefined)?.album : undefined);
	const there = asked && await find(asked);
	const album: Up['album'] = { name: there?.name ?? name, id: there?.id };
	// Noted before it is asked for: the answer can get lost after the server made it.
	for (const one of up) one.album = album;
	if (album.id === undefined) {
		try {
			album.id = (await createMediaAlbum(token, { scopeType, scopeId, name })).id;
		} catch (error) {
			if (!answered(error)) album.id = (await find(album).catch(() => undefined))?.id;
			else for (const one of up) delete one.album;
			if (album.id === undefined) throw error;
		}
	}
	return { id: album.id, name: album.name };
}

export interface UploadOrchestratorContext {
	files: File[];
	channelId: string;
	/** Null while nobody knows what kind of room it is. Then the server is asked whether files have to be encrypted. */
	channelType: string | null;
	dmChannelId: string | undefined;
	dmOtherDbUserId: number | null;
	authToken: string | null;
	messageInput: string;
	replyToId: string | undefined;
	markAsSpoiler: boolean;
	captionEntities: MessageEntity[];
	createAlbum: boolean;
	albumName: string;
	/** `albumName` comes from the words of the message, and nobody typed another one. */
	albumNameSuggested: boolean;
	albumScopeType: MediaAlbumScopeType | null;
	albumScopeId: string | null;
	/** When set, files are added to this existing album instead of a new one. */
	targetAlbum: { id: number; name: string } | null;
	/** The new album is there. The files may still not get into it, and then the next try goes into this one. */
	onAlbumMade?: (album: { id: number; name: string }) => void;
	getCompressionMetadata: (file: File) => UploadVideoCompressionMetadata | undefined;
	/** `exact` is the same percentage before rounding: a third of three files is one whole file. */
	onProgress: (pct: number, exact: number) => void;
	isCurrent?: () => boolean;
	/** The member's Stop; cancels the upload request in flight (see uploadFileResumable). */
	signal?: AbortSignal;
}

export interface UploadMessageSpec {
	text: string;
	type: 'file';
	options: Record<string, unknown>;
}

export async function orchestrateUpload(ctx: UploadOrchestratorContext): Promise<UploadMessageSpec> {
	const assertCurrent = () => { if (ctx.isCurrent && !ctx.isCurrent()) throw new Error('Upload context changed'); };
	assertCurrent();
	const {
		files,
		channelId,
		channelType,
		authToken,
		messageInput,
		replyToId,
		markAsSpoiler,
		captionEntities,
		createAlbum,
		albumName,
		albumNameSuggested,
		albumScopeType,
		albumScopeId,
		targetAlbum,
		getCompressionMetadata,
		onProgress
	} = ctx;

	const totalFiles = files.length;
	let completedFiles = 0;
	/** The key the last file went up with. Encryption can begin, or its key change, while files are going up. */
	let keyNow = 0;
	const older = ({ upload }: Up) => (upload.attachmentEncryption?.epoch ?? 0) < keyNow;
	const e2eeEligible = shouldAttemptE2eeForChannelType(channelType);
	const place = JSON.stringify([composerDraftRealm(), channelId, get(photoPlaceOut)]);
	const progress = (filePct: number) => {
		const overall = ((completedFiles + filePct / 100) / totalFiles) * 100;
		onProgress(Math.round(overall), overall);
	};

	const bringUp = async (chosen: File): Promise<Up> => {
		let up = upAlready.get(chosen);
		if (up?.place !== place) up = undefined;
		if (up?.whole && !e2eeEligible && !up.upload.attachmentEncryption) return up;
		const file = await withoutPlace(chosen);
		assertCurrent();
		let uploadFile = file;
		let attachmentEncryption: E2eeAttachmentMeta | undefined;
		let resume: true | UploadInMemory = true;
		let begun = e2eeEligible ? sealedAlready.get(chosen) : undefined;
		if (begun?.place !== place) begun = undefined;
		let videoCompression = getCompressionMetadata(chosen);

		// E2EE status is meaningful only for DMs/private group conversations.
		// Shared/public channels must never be forced through the private-room
		// status endpoint: that endpoint deliberately rejects non-conversations.
		// For eligible conversations we remain fail-closed — an E2EE/status error
		// aborts rather than quietly uploading plaintext.
		if (e2eeEligible) {
			const encrypted = await encryptAttachmentForChannel(channelId, file, begun?.sealed).catch((error) => { throw new FileNotSealedError(error); });
			if (encrypted !== begun?.sealed) {
				sealedAlready.delete(chosen);
				begun = undefined;
			}
			if (encrypted) {
				// Albums are server-side indexes containing attachment names/captions. Do
				// not quietly punch a metadata hole through E2EE; encrypted albums can be a
				// separate feature later. Said before the first byte goes up, not after the last.
				if (createAlbum) {
					throw new Error('Shared albums are not available inside an E2EE conversation because the current album index is server-readable.');
				}
				uploadFile = encrypted.file;
				attachmentEncryption = encrypted.metadata;
				begun ??= { place, sealed: encrypted, upload: {} };
				resume = begun.upload;
				// Video transcode/thumbnail helpers require plaintext and therefore do
				// not run on operator-blind attachments.
				videoCompression = undefined;
			} else if (keyNow) {
				// It was encrypted a moment ago, so this answer opens no file.
				throw new FileNotSealedError(new E2eeUnansweredError(null));
			}
		}
		// Up already, but readable or for the keys of before: this message needs it as the chat is now.
		if (up?.upload.attachmentEncryption?.epoch !== attachmentEncryption?.epoch) up = undefined;

		if (!up) {
			if (begun) sealedAlready.set(chosen, begun);
			const result = await uploadFileResumable(
				uploadFile,
				channelId,
				progress,
				resume,
				videoCompression,
				ctx.isCurrent,
				ctx.signal
			).catch((error) => { throw e2eeEligible && !attachmentEncryption ? readableFileRefused(error) : error; });
			// Original filename/MIME/size live only inside the encrypted message
			// payload when E2EE is active. The upload endpoint already saw only the
			// opaque encrypted File above.
			up = { place, whole: false, askedIn: null, albums: new Map(), upload: {
				fileUrl: result.fileUrl,
				fileName: file.name,
				fileSize: file.size,
				mimeType: file.type || null,
				attachmentStorage: result.attachmentStorage,
				attachmentEncryption
			} };
			upAlready.set(chosen, up);
			sealedAlready.delete(chosen);
			assertCurrent();
		}
		if (!up.whole) {
			// Before the message goes, so that everybody gets the copy first.
			const smallCopy = attachmentEncryption && totalFiles > MOST_SEALED_COPIES ? undefined : await addSmallCopy({ file, fileUrl: up.upload.fileUrl, channelId, encrypted: Boolean(attachmentEncryption), signal: ctx.signal });
			assertCurrent();
			up.upload.smallCopy = smallCopy;
			up.whole = true;
		}
		return up;
	};

	const up: Up[] = [];
	const bring = async (at: number) => {
		assertCurrent();
		up[at] = await bringUp(files[at]);
		keyNow = up[at].upload.attachmentEncryption?.epoch ?? 0;
		completedFiles = up.filter((one) => !older(one)).length;
		progress(0);
	};
	for (let at = 0; at < files.length; at++) await bring(at);
	// What went up before that goes up once more: the message takes all of them as the chat is now.
	for (let at: number; (at = up.findIndex(older)) !== -1;) await bring(at);
	const tooManyCopies = totalFiles > MOST_SEALED_COPIES && up.some(({ upload }) => upload.attachmentEncryption);
	const uploadedFiles: UploadedFileRecord[] = up.map(({ upload }) => tooManyCopies ? { ...upload, smallCopy: undefined } : { ...upload });

	let sharedAlbumName: string | null = null;
	if (createAlbum && authToken && albumScopeType && albumScopeId) {
		assertCurrent();
		// Sending can take longer than the sign-in it began with.
		const album = targetAlbum ?? await newAlbum(getAuthToken() ?? authToken, albumScopeType, albumScopeId, albumName.trim() || 'Upload', albumNameSuggested, up);
		if (!targetAlbum) ctx.onAlbumMade?.(album);
		const wish = JSON.stringify([messageInput, markAsSpoiler]);
		const lies = (one: Up) => one.albums.get(album.id) === wish;
		// When all of them lie there already, no other answer says that the album was deleted meanwhile. Only that
		// keeps the message back: without an answer it goes, and waits for the connection if it has to.
		if (targetAlbum && up.every(lies)) await checkMediaAlbum(getAuthToken() ?? authToken, album.id, ctx.signal).catch((error) => { if (albumIsGone(error)) throw error; });
		for (const [i, one] of up.entries()) {
			assertCurrent();
			if (lies(one)) continue;
			one.askedIn = one.albums.has(album.id) ? album.id : null;
			one.albums.set(album.id, null);
			await intoAlbum.put(channelId, album.id, files[i], { arrived: one, caption: messageInput, spoiler: markAsSpoiler, isCurrent: ctx.isCurrent, signal: ctx.signal });
			one.albums.set(album.id, wish);
		}
		sharedAlbumName = album.name;
	}
	assertCurrent();

	if (uploadedFiles.length === 1) {
		const f = uploadedFiles[0];
		return {
			text: messageInput || `Shared: ${f.fileName}`,
			type: 'file',
			options: {
				fileUrl: f.fileUrl,
				fileName: f.fileName,
				fileSize: f.fileSize,
				attachmentStorage: f.attachmentStorage,
				attachmentEncryption: f.attachmentEncryption,
				smallCopy: f.smallCopy,
				replyTo: replyToId,
				isSpoiler: markAsSpoiler,
				entities: captionEntities
			}
		};
	}

	const fallbackText = sharedAlbumName
		? `Shared ${uploadedFiles.length} photos in album "${sharedAlbumName}"`
		: `Shared ${uploadedFiles.length} files`;

	return {
		text: messageInput || fallbackText,
		type: 'file',
		options: {
			files: uploadedFiles,
			replyTo: replyToId,
			isSpoiler: markAsSpoiler,
			entities: captionEntities
		}
	};
}
