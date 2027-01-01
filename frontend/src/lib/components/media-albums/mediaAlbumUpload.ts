import { addSmallCopy, makeSmallCopy } from '$lib/components/chat/smallCopy';
import { uploadFileResumable } from '$lib/components/chat/uploadResumable';
import { getAuthToken, sameSignIn } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';

export interface UploadedAlbumFile {
	fileUrl: string;
	fileName: string;
	fileSize: number;
	mimeType: string | null;
}

/** False once this page went to another server or another account. Nothing of the file goes there. */
function whileHere(): () => boolean {
	const server = getServerUrl(), token = getAuthToken();
	return () => {
		const now = getAuthToken();
		return getServerUrl() === server && (now === token || (!!now && !!token && sameSignIn(token, now)));
	};
}

/** The work waits for its small copy. No longer than this: a tired phone may never finish a huge photo. */
const COPY_MS = 20_000;

/**
 * Upload a file that will become an album item of the given room. It is an ordinary attachment
 * of that room, so the server checks that the person may take part there. The admins-only
 * /api/upload route is for server branding and is never used here.
 */
export async function uploadAlbumFile(
	channelId: string,
	file: File,
	stillWanted: () => boolean = () => true,
	/** Aborted when somebody left: a request that hangs ends then too. */
	signal?: AbortSignal,
	copyMs = COPY_MS
): Promise<UploadedAlbumFile> {
	if (!channelId) throw new Error('Open a room first; files are uploaded to a room.');
	const here = whileHere();
	const isCurrent = () => here() && stillWanted();
	const uploaded = await uploadFileResumable(file, channelId, () => {}, false, undefined, isCurrent, signal, true);
	if (!uploaded.fileUrl) throw new Error('Upload did not return a file URL.');
	// For the lists, before anybody sees the picture there. Albums of encrypted chats take none. It never fails.
	// Making it takes a moment: whoever changed the server or the account meanwhile sends it nowhere.
	const make = async (photo: File) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<null>((done) => { timer = setTimeout(() => done(null), copyMs); });
		const copy = await Promise.race([makeSmallCopy(photo), late]).finally(() => clearTimeout(timer));
		return isCurrent() ? copy : null;
	};
	if (isCurrent()) await addSmallCopy({ file, fileUrl: uploaded.fileUrl, channelId, encrypted: false, signal }, make);
	return {
		fileUrl: uploaded.fileUrl,
		fileName: uploaded.fileName,
		fileSize: uploaded.fileSize,
		mimeType: file.type || null
	};
}
