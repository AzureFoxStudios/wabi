import { getAuthToken, getGuestSessionId } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
import { composerDraftRealm } from '$lib/composerDraftState';
import { captureGroupAccess } from '$lib/groupAccess';
import { whenServerHasTime } from '$lib/api/busyServer';

export type UploadVideoCompressionMetadata = {
	scheme: 'wabi-video-compression-v1';
	runtime: string;
	preset: string;
	originalSize: number;
	compressedSize: number;
	codec: 'vp9' | 'vp8' | 'h264' | 'hevc' | 'av1' | 'unknown';
	mimeType: string;
	durationMs: number;
	estimatedOutputBytes?: number;
};

export type AttachmentStorageMetadata = {
	scheme: 'wabi-storage-v1';
	compressed: boolean;
	codec: 'identity' | 'gzip';
	originalSize: number;
	storedSize: number;
	atRestEncrypted: boolean;
};

export type UploadFileResumableResult = {
	fileUrl: string;
	fileName: string;
	fileSize: number;
	attachmentStorage?: AttachmentStorageMetadata;
};

const RESUMABLE_UPLOAD_CHUNK_SIZE = 1024 * 1024;
const RESUMABLE_UPLOAD_MAX_RETRIES = 4;

function getUploadAuthHeaders(includeJsonContentType = false): Record<string, string> {
	const headers: Record<string, string> = {};
	if (includeJsonContentType) {
		headers['Content-Type'] = 'application/json';
	}
	const authToken = getAuthToken();
	if (authToken) {
		headers['Authorization'] = `Bearer ${authToken}`;
		return headers;
	}
	const sessionId = getGuestSessionId();
	if (sessionId) {
		headers['X-Session-Id'] = sessionId;
	}
	return headers;
}

/** The server does not take the file and says why. `answer` also holds the code and the end of a mute or time-out. */
export class UploadRefusedError extends Error {
	readonly status = 403;
	constructor(readonly answer: { error: string; code?: string; until?: string | null }) {
		super(answer.error);
		this.name = 'UploadRefusedError';
	}
}

/** A refusal in the server's own words (guests, room rules). Every failure keeps its status. */
async function uploadRefusal(response: Response, fallback: string): Promise<Error & { status: number }> {
	const payload = response.status === 403 ? await response.json().catch(() => null) : null;
	return typeof payload?.error === 'string' && payload.error.trim() ? new UploadRefusedError(payload)
		: Object.assign(new Error(fallback), { status: response.status });
}

function getResumeStorageKey(realm: string | null, channelId: string, file: File): string {
	// Legacy unowned resume hints are left untouched, never adopted by a login.
	return `upload-resume:v2:${JSON.stringify([realm, channelId, file.name, file.size, file.lastModified])}`;
}

export async function uploadFileResumable(
	file: File,
	channelId: string,
	onProgress: (fileProgressPercent: number) => void,
	allowPersistentResume = true,
	videoCompression?: UploadVideoCompressionMetadata,
	isCurrent: () => boolean = () => true,
	/**
	 * The member's Stop: aborting cancels the request in flight and ends the upload. The resume
	 * hint is kept, so uploading the same file again continues from the bytes the server holds.
	 */
	signal?: AbortSignal,
	/** The file goes into an album of the room, so the room's album rule decides whether it may be stored readable. */
	forAlbum = false
): Promise<UploadFileResumableResult> {
	const serverUrl = getServerUrl();
	const realm = composerDraftRealm();
	const groupCurrent = captureGroupAccess(channelId);
	const assertCurrent = () => {
		if (signal?.aborted || !isCurrent() || !groupCurrent() || composerDraftRealm() !== realm || getServerUrl() !== serverUrl) {
			throw new Error('Upload context changed');
		}
	};
	// Check both sides of every await, before another request can use credentials.
	// Many small files on a fast network meet the server's limit; the upload waits and goes on.
	const scopedFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => whenServerHasTime(async () => {
		assertCurrent();
		const response = await fetch(input, signal ? { ...init, signal } : init);
		assertCurrent();
		return response;
	}, signal);
	assertCurrent();
	const resumeKey = getResumeStorageKey(realm, channelId, file);
	const previousUploadId = allowPersistentResume ? localStorage.getItem(resumeKey) || undefined : undefined;

	let initResponse = await scopedFetch(`${serverUrl}/api/upload/resumable/init`, {
		method: 'POST',
		headers: getUploadAuthHeaders(true),
		credentials: 'include',
		body: JSON.stringify({
			uploadId: previousUploadId,
			fileName: file.name,
			fileSize: file.size,
			mimeType: file.type || 'application/octet-stream',
			channelId,
			videoCompression: videoCompression || null,
			...(forAlbum ? { forAlbum: true } : {})
		})
	});
	if (!initResponse.ok) {
		// A 401 here means the access token expired while the user was
		// composing (refresh happens in the background on other requests).
		// Try ONE refresh + retry before giving up — the old behavior threw
		// instantly, silently killing uploads and the posts that carried them.
		if (initResponse.status === 401 || initResponse.status === 403) {
			const { tryRefresh } = await import('$lib/api/authRefresh');
			if (await tryRefresh(serverUrl)) {
				const retry = await scopedFetch(`${serverUrl}/api/upload/resumable/init`, {
					method: 'POST',
					headers: getUploadAuthHeaders(true),
					credentials: 'include',
					body: JSON.stringify({
						uploadId: previousUploadId,
						fileName: file.name,
						fileSize: file.size,
						mimeType: file.type || 'application/octet-stream',
						channelId,
						videoCompression: videoCompression || null,
						...(forAlbum ? { forAlbum: true } : {})
					})
				});
				if (retry.ok) {
					initResponse = retry;
				} else {
					throw await uploadRefusal(retry, `Resumable init failed (${retry.status})`);
				}
			} else {
				throw await uploadRefusal(initResponse, `Resumable init failed (${initResponse.status}) — please sign in again`);
			}
		} else {
			throw await uploadRefusal(initResponse, `Resumable init failed (${initResponse.status})`);
		}
	}

	const initResult = await initResponse.json();
	assertCurrent();
	const uploadId = initResult.uploadId as string;
	let uploadToken = initResult.uploadToken as string;
	if (allowPersistentResume) {
		localStorage.setItem(resumeKey, uploadId);
	}

	if (initResult.completed && initResult.fileUrl) {
		if (allowPersistentResume) localStorage.removeItem(resumeKey);
		return {
			fileUrl: initResult.fileUrl as string,
			fileName: file.name,
			fileSize: file.size,
			attachmentStorage: initResult.attachmentStorage as AttachmentStorageMetadata | undefined
		};
	}

	let uploadedBytes = Number(initResult.uploadedBytes || 0);
	onProgress((uploadedBytes / Math.max(file.size, 1)) * 100);

	while (uploadedBytes < file.size) {
		const chunkEnd = Math.min(uploadedBytes + RESUMABLE_UPLOAD_CHUNK_SIZE, file.size);
		const chunkBlob = file.slice(uploadedBytes, chunkEnd);

		let uploadedThisChunk = false;
		let attempt = 0;
		while (!uploadedThisChunk && attempt < RESUMABLE_UPLOAD_MAX_RETRIES) {
			attempt++;
			try {
				const chunkResponse = await scopedFetch(
					`${serverUrl}/api/upload/resumable/chunk?uploadId=${encodeURIComponent(uploadId)}&offset=${uploadedBytes}`,
					{
						method: 'PUT',
						headers: {
							...getUploadAuthHeaders(),
							'x-upload-token': uploadToken
						},
						credentials: 'include',
						body: chunkBlob
					}
				);
				if (chunkResponse.status === 403) {
					const refreshResponse = await scopedFetch(`${serverUrl}/api/upload/resumable/init`, {
						method: 'POST',
						headers: getUploadAuthHeaders(true),
						credentials: 'include',
						body: JSON.stringify({
							uploadId,
							fileName: file.name,
							fileSize: file.size,
							mimeType: file.type || 'application/octet-stream',
							channelId,
							videoCompression: videoCompression || null,
							...(forAlbum ? { forAlbum: true } : {})
						})
					});
					if (!refreshResponse.ok) {
						throw await uploadRefusal(refreshResponse, `Upload token refresh failed (${refreshResponse.status})`);
					}
					const refresh = await refreshResponse.json();
					assertCurrent();
					uploadToken = refresh.uploadToken as string;
					uploadedBytes = Number(refresh.uploadedBytes || uploadedBytes);
					onProgress((uploadedBytes / Math.max(file.size, 1)) * 100);
					uploadedThisChunk = true;
					break;
				}

				if (chunkResponse.status === 409) {
					const conflict = await chunkResponse.json();
					assertCurrent();
					const expectedOffset = Number(conflict.expectedOffset);
					if (Number.isFinite(expectedOffset) && expectedOffset >= 0) {
						uploadedBytes = expectedOffset;
						if (conflict.uploadToken) {
							uploadToken = conflict.uploadToken as string;
						}
						onProgress((uploadedBytes / Math.max(file.size, 1)) * 100);
						uploadedThisChunk = true;
						break;
					}
				}

				if (!chunkResponse.ok) {
					throw new Error(`Chunk upload failed (${chunkResponse.status})`);
				}

				const chunkResult = await chunkResponse.json();
				assertCurrent();
				uploadedBytes = Number(chunkResult.uploadedBytes || uploadedBytes);
				if (chunkResult.uploadToken) {
					uploadToken = chunkResult.uploadToken as string;
				}
				onProgress((uploadedBytes / Math.max(file.size, 1)) * 100);
				uploadedThisChunk = true;
			} catch (error) {
				assertCurrent();
				// The server no longer lets this person upload here: asking again changes nothing.
				const refused = (error as { status?: number }).status === 403;
				if (refused || attempt >= RESUMABLE_UPLOAD_MAX_RETRIES) {
					throw error;
				}
				await new Promise((resolve) => setTimeout(resolve, attempt * 400));
			}
		}
	}

	const completeResponse = await scopedFetch(`${serverUrl}/api/upload/resumable/complete`, {
		method: 'POST',
		headers: getUploadAuthHeaders(true),
		credentials: 'include',
		body: JSON.stringify({ uploadId, uploadToken })
	});
	if (!completeResponse.ok) {
		throw await uploadRefusal(completeResponse, `Resumable complete failed (${completeResponse.status})`);
	}

	const completeResult = await completeResponse.json();
	assertCurrent();
	if (allowPersistentResume) localStorage.removeItem(resumeKey);

	return {
		fileUrl: completeResult.fileUrl as string,
		fileName: file.name,
		fileSize: file.size,
		attachmentStorage: completeResult.attachmentStorage as AttachmentStorageMetadata | undefined
	};
}
