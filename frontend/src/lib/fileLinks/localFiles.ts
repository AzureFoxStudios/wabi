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

/**
 * Keep the bytes of every `blob:` address of this window for as long as it lasts,
 * whoever makes it: a save button makes one, clicks it and drops it at once.
 */
export function rememberBlobUrls(view: { URL: typeof URL } = window): void {
	const make = view.URL.createObjectURL, drop = view.URL.revokeObjectURL;
	view.URL.createObjectURL = (object) => {
		const url = make.call(view.URL, object);
		if (object instanceof Blob) files.set(url, object);
		return url;
	};
	view.URL.revokeObjectURL = (url) => {
		files.delete(url);
		drop.call(view.URL, url);
	};
}

/** The bytes behind a `blob:` or `data:` address, at once, or null. */
export function bytesAt(address: string): Blob | null {
	const local = files.get(address);
	if (local) return local;
	const data = /^data:([^,]*?)(;base64)?,(.*)$/is.exec(address);
	if (!data) return null;
	try {
		const text = decodeURIComponent(data[3]);
		if (!data[2]) return new Blob([text], { type: data[1] });
		const plain = atob(text), bytes = new Uint8Array(plain.length);
		// Uint8Array.from with a function takes thirty times as long, seconds for a large model.
		for (let i = 0; i < plain.length; i += 1) bytes[i] = plain.charCodeAt(i);
		return new Blob([bytes], { type: data[1] });
	} catch {
		return null;
	}
}
