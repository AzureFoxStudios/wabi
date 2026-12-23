/**
 * Files that live in this app only: a drawing it converted, a model picked on
 * this computer, a picture it decrypted. The content rules of the desktop app let
 * no `fetch` read a `blob:` address, not even one this page made itself, so the
 * bytes are kept beside the address and `fetchUpload` answers from here.
 */
const files = new Map<string, Blob>();

export function localFileUrl(blob: Blob): string {
	const url = URL.createObjectURL(blob);
	files.set(url, blob);
	return url;
}

export function revokeLocalFileUrl(url: string): void {
	files.delete(url);
	URL.revokeObjectURL(url);
}

export const localFile = (url: string): Blob | undefined => files.get(url);
