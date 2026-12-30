import { uploadFileResumable } from '$lib/components/chat/uploadResumable';

export interface UploadedAlbumFile {
	fileUrl: string;
	fileName: string;
	fileSize: number;
	mimeType: string | null;
}

/**
 * Upload a file that will become an album item of the given room. It is an ordinary attachment
 * of that room, so the server checks that the person may take part there. The admins-only
 * /api/upload route is for server branding and is never used here.
 */
export async function uploadAlbumFile(
	channelId: string,
	file: File,
	isCurrent: () => boolean = () => true,
	/** Aborted when somebody left: a request that hangs ends then too. */
	signal?: AbortSignal
): Promise<UploadedAlbumFile> {
	if (!channelId) throw new Error('Open a room first; files are uploaded to a room.');
	const uploaded = await uploadFileResumable(file, channelId, () => {}, false, undefined, isCurrent, signal, true);
	if (!uploaded.fileUrl) throw new Error('Upload did not return a file URL.');
	return {
		fileUrl: uploaded.fileUrl,
		fileName: uploaded.fileName,
		fileSize: uploaded.fileSize,
		mimeType: file.type || null
	};
}
