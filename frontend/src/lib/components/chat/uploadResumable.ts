import { getAuthToken, getGuestSessionId } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
import { composerDraftRealm } from '$lib/composerDraftState';
import { captureGroupAccess } from '$lib/groupAccess';
import { whenServerHasTime } from '$lib/api/busyServer';
import { withoutPlace } from '$lib/privacy/photoPlace';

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

/** There is no room left on the disk of the server. */
const FULL = 507;

const KIB = 1024;
const FIRST_PIECE = 64 * KIB;
const SMALLEST_PIECE = 16 * KIB;
/** A failed piece is sent again, so it should not be larger than this on any line. */
const LARGEST_PIECE = 1024 * KIB;
/**
 * How much is sent in one piece. The server gives a piece 30 seconds, and a phone with one bar of
 * signal sends about 6 kB in one, so an upload begins small and grows with what the line can do.
 * The next file goes on with what this one found out.
 */
let pieceSize = FIRST_PIECE;
/** The breaks between tries without one new byte. Together they outlast a short tunnel. */
const BREAKS_MS = [400, 1000, 2000, 4000, 8000, 15_000, 15_000];
/**
 * When an upload last gave up after all of them. For a minute after that, or until a piece arrives
 * again, uploads take only the short breaks: fifty pictures without a signal are not fifty long waits.
 */
let gaveUpAt = -Infinity;
const patienceLeft = (tries: number) => tries < (performance.now() - gaveUpAt > 60_000 ? BREAKS_MS.length : 3);

function learnFrom(sent: number, tookMs: number): void {
	if (tookMs > 20_000) pieceSize = Math.max(SMALLEST_PIECE, Math.floor(sent / 2));
	// Only a whole piece says something: the end of a file is quick on any line.
	else if (tookMs < 5000 && sent >= pieceSize) pieceSize = Math.min(LARGEST_PIECE, pieceSize * (tookMs < 500 ? 4 : 2));
}

/** Waits, but not a moment longer than until the member presses Stop. */
const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
	if (signal?.aborted) return resolve();
	const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
	const timer = setTimeout(done, ms);
	signal?.addEventListener('abort', done);
});
/** What this gives, or nothing as soon as the member presses Stop. */
const unlessStopped = <T>(work: Promise<T>, signal?: AbortSignal) => new Promise<T | undefined>((resolve, reject) => {
	const stopped = () => resolve(undefined);
	if (signal?.aborted) stopped();
	signal?.addEventListener('abort', stopped);
	void work.then(resolve, reject).finally(() => signal?.removeEventListener('abort', stopped));
});

/** Asks with the same breaks for as long as there is `noAnswer`, or until the member presses Stop. */
export async function untilAnswered<T>(ask: () => Promise<T>, noAnswer: (error: unknown) => boolean, signal?: AbortSignal): Promise<T> {
	for (let tries = 0; ; tries++) {
		try { return await ask(); }
		catch (error) {
			if (!noAnswer(error)) throw error;
			if (!patienceLeft(tries)) { gaveUpAt = performance.now(); throw error; }
			await pause(BREAKS_MS[tries], signal);
			if (signal?.aborted) throw error;
		}
	}
}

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

/** The server does not take the file and says why, in the reader's language (limits) or in its own words (guests, room rules). `answer` also holds the code and the end of a mute or time-out. */
export class UploadRefusedError extends Error {
	constructor(readonly answer: { error?: string; code?: string; until?: string | null }, readonly status = 403, words = answer.error) {
		super(words);
		this.name = 'UploadRefusedError';
	}
}

/** What the server said to a file it did not take. Every failure keeps its status. */
async function uploadRefusal(response: Response, fallback: string): Promise<Error & { status: number }> {
	const payload = await response.json().catch(() => null);
	// Without this part of the app the server's English says it too.
	const limit = typeof payload?.code === 'string' ? await import('$lib/limitRefusal').then((known) => known.limitRefusalText(payload), () => null) : null;
	const spoken = (response.status === 403 || payload?.code) && typeof payload?.error === 'string' && payload.error.trim() ? payload.error : null;
	const words = limit || spoken;
	// `said`: the words are for the person who uploads, not for the console. `limit`: without the file it would go through.
	return Object.assign(words ? new UploadRefusedError(payload, response.status, words) : new Error(fallback), { status: response.status, said: !!words, limit: !!limit });
}

function getResumeStorageKey(realm: string | null, channelId: string, file: File): string {
	// Legacy unowned resume hints are left untouched, never adopted by a login.
	return `upload-resume:v2:${JSON.stringify([realm, channelId, file.name, file.size, file.lastModified])}`;
}

/** Holds the number of an upload in memory only, for as long as the caller keeps it. */
export type UploadInMemory = { uploadId?: string };

export async function uploadFileResumable(
	file: File,
	channelId: string,
	onProgress: (fileProgressPercent: number) => void,
	/** Where the number is noted that a later try goes on with: on this device, in what the caller holds, or nowhere. */
	resume: boolean | UploadInMemory = true,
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
	file = await withoutPlace(file);
	const resumeKey = getResumeStorageKey(realm, channelId, file);
	const inMemory = typeof resume === 'object' ? resume : null;
	const onDevice = resume === true;
	const previousUploadId = onDevice ? localStorage.getItem(resumeKey) || undefined : inMemory?.uploadId;

	/** The renewal of the sign-in did not get through, and there is still something to renew it with. */
	let renewLater = false;
	/** The sign-in may have run out meanwhile, also during a long upload: then it is renewed and asked once more. */
	const signedInPost = async (step: 'init' | 'complete', body: () => unknown): Promise<Response> => {
		const post = () => scopedFetch(`${serverUrl}/api/upload/resumable/${step}`, {
			method: 'POST',
			headers: getUploadAuthHeaders(true),
			credentials: 'include',
			body: JSON.stringify(body())
		});
		renewLater = false;
		const response = await post();
		if (response.status !== 401 && response.status !== 403) return response;
		const { tryRefresh, getRefreshToken } = await import('$lib/api/authRefresh');
		// Renewing can take a while on a slow line. Stop does not wait for it.
		const renewed = await unlessStopped(tryRefresh(serverUrl), signal);
		// Only Stop is looked at here. A refused renewal signs out, and then the member should read that.
		if (signal?.aborted) assertCurrent();
		if (renewed) return post();
		renewLater = response.status === 401 && Boolean(getRefreshToken(serverUrl));
		return response;
	};
	/** Asks until there is an answer, with the same breaks as for the pieces. A refusal is an answer. */
	const patiently = async (ask: () => Promise<Response>, noAnswer: (status: number) => boolean = () => false): Promise<{ response: Response; answer?: any }> => {
		for (let tries = 0; ; tries++) {
			let response: Response | undefined, failure: unknown;
			try {
				response = await ask();
				// Read here, because an answer can also break off in the middle.
				if (response.ok) return { response, answer: await response.json() };
				// From 502 on it is the proxy or the host that speaks, not Wabi, except about its full disk.
				if (![408, 429].includes(response.status) && (response.status < 502 || response.status === FULL) && !renewLater && !noAnswer(response.status)) return { response };
			} catch (error) {
				failure = error;
			}
			assertCurrent();
			if (!patienceLeft(tries)) {
				gaveUpAt = performance.now();
				if (failure || !response) throw failure;
				return { response };
			}
			await pause(BREAKS_MS[tries], signal);
			assertCurrent();
		}
	};
	/** Begins the upload, or asks how much of it the server already has. */
	const askWhereItStands = async (known?: string, noAnswer?: (status: number) => boolean) => {
		const { response, answer } = await patiently(() => signedInPost('init', () => ({
			uploadId: known,
			fileName: file.name,
			fileSize: file.size,
			mimeType: file.type || 'application/octet-stream',
			channelId,
			videoCompression: videoCompression || null,
			...(forAlbum ? { forAlbum: true } : {})
		})), noAnswer);
		if (!response.ok) {
			throw await uploadRefusal(response, `Resumable init failed (${response.status})${response.status === 401 ? ', please sign in again' : ''}`);
		}
		assertCurrent();
		if (onDevice) localStorage.setItem(resumeKey, answer.uploadId as string);
		if (inMemory) inMemory.uploadId = answer.uploadId as string;
		return answer;
	};

	const initResult = await askWhereItStands(previousUploadId);
	let uploadId = initResult.uploadId as string;
	let uploadToken = initResult.uploadToken as string;

	if (initResult.completed && initResult.fileUrl) {
		if (onDevice) localStorage.removeItem(resumeKey);
		return {
			fileUrl: initResult.fileUrl as string,
			fileName: file.name,
			fileSize: file.size,
			attachmentStorage: initResult.attachmentStorage as AttachmentStorageMetadata | undefined
		};
	}

	let uploadedBytes = Number(initResult.uploadedBytes || 0);
	const report = () => onProgress((uploadedBytes / Math.max(file.size, 1)) * 100);
	report();

	let triesWithoutProgress = 0;
	while (uploadedBytes < file.size) {
		const piece = file.slice(uploadedBytes, Math.min(uploadedBytes + pieceSize, file.size));
		const began = performance.now();
		let failure: unknown;
		try {
			const response = await scopedFetch(
				`${serverUrl}/api/upload/resumable/chunk?uploadId=${encodeURIComponent(uploadId)}&offset=${uploadedBytes}`,
				{
					method: 'PUT',
					headers: {
						...getUploadAuthHeaders(),
						'x-upload-token': uploadToken
					},
					credentials: 'include',
					body: piece
				}
			);
			if (response.ok) {
				const answer = await response.json();
				assertCurrent();
				uploadedBytes = Number(answer.uploadedBytes || uploadedBytes);
				if (answer.uploadToken) uploadToken = answer.uploadToken as string;
				learnFrom(piece.size, performance.now() - began);
				triesWithoutProgress = 0;
				gaveUpAt = -Infinity;
				report();
				continue;
			}
			failure = Object.assign(new Error(`Chunk upload failed (${response.status})`), { status: response.status });
		} catch (error) {
			assertCurrent();
			failure = error;
		}

		// Too much for this line, perhaps. Each such try costs 30 seconds, so a big step down.
		if (performance.now() - began > 15_000) pieceSize = Math.max(SMALLEST_PIECE, Math.min(FIRST_PIECE, Math.floor(piece.size / 4)));
		// It ended early for another reason, a cut connection perhaps. What is sent once more is not large.
		else pieceSize = Math.min(pieceSize, FIRST_PIECE);
		if (!patienceLeft(triesWithoutProgress)) {
			gaveUpAt = performance.now();
			throw failure;
		}
		await pause(BREAKS_MS[triesWithoutProgress++], signal);
		assertCurrent();
		// The piece may have arrived and only the answer got lost, so the server says where to go on.
		const now = await askWhereItStands(uploadId, (status) => status === 500);
		uploadId = now.uploadId as string;
		uploadToken = now.uploadToken as string;
		const has = Number(now.uploadedBytes || 0);
		if (has > uploadedBytes) triesWithoutProgress = 0;
		uploadedBytes = has;
		report();
	}

	const { response: completeResponse, answer: completeResult } = await patiently(() => signedInPost('complete', () => ({ uploadId, uploadToken })));
	if (!completeResponse.ok) {
		throw await uploadRefusal(completeResponse, `Resumable complete failed (${completeResponse.status})`);
	}

	assertCurrent();
	if (onDevice) localStorage.removeItem(resumeKey);

	return {
		fileUrl: completeResult.fileUrl as string,
		fileName: file.name,
		fileSize: file.size,
		attachmentStorage: completeResult.attachmentStorage as AttachmentStorageMetadata | undefined
	};
}
