import { mayGetSmallCopy } from '$lib/components/chat/smallCopy';
import { smallUrl } from '$lib/fileLinks/uploadLinks';

/**
 * The address a list shows a picture under: its small copy, where one can exist. A picture without
 * one answers there with itself, so asking costs nothing; `PhotoInSteps` sees which of the two came.
 */
export function listedPicture(address: string, file: { attachmentMime: string | null; attachmentSize: number | null }): string {
	return mayGetSmallCopy({ type: file.attachmentMime ?? '', size: file.attachmentSize ?? 0 }) ? smallUrl(address) : address;
}
