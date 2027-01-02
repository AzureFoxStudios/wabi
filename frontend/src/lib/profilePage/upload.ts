import { getAuthToken } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
import { withoutPlace } from '$lib/privacy/photoPlace';
import { isPagePicture } from './model';

export const PICTURE_TYPES = 'image/png,image/jpeg,image/gif,image/webp';
const MAX_BYTES = 10 * 1024 * 1024;

export type UploadRefusal = 'type' | 'size' | 'failed';

/** Puts a picture on the server and returns its address there. */
export async function uploadPagePicture(file: File): Promise<{ url: string } | { refused: UploadRefusal }> {
	if (!PICTURE_TYPES.split(',').includes(file.type)) return { refused: 'type' };
	if (file.size > MAX_BYTES) return { refused: 'size' };
	try {
		const body = new FormData();
		body.append('file', await withoutPlace(file), file.name || 'picture.png');
		const response = await fetch(`${getServerUrl()}/api/upload-profile-media`, { method: 'POST', headers: { Authorization: `Bearer ${getAuthToken()}` }, body });
		if (response.status === 413) return { refused: 'size' };
		const url = (await response.json().catch(() => ({})) as { fileUrl?: unknown }).fileUrl;
		return response.ok && typeof url === 'string' && isPagePicture(url) ? { url } : { refused: 'failed' };
	} catch (error) {
		console.warn('[Profile] picture upload failed:', error);
		return { refused: 'failed' };
	}
}
