/**
 * The copies of files this app keeps so that they need not be loaded again, and forgetting them.
 *
 * - The service worker keeps uploaded files as they are on the server (`static/sw.js`). It asks the
 *   server before each use.
 * - Pictures decrypted in this window stay here, in memory only and up to a limit, so that coming
 *   back to a room does not decrypt them again. Whoever shows one asks the server first
 *   (`message/E2eeImage.svelte`).
 *
 * Both go with a sign-out, and with a message that is deleted while the app is open.
 */
import { onAuthSessionCleared } from '$lib/authSession';
import { plainUploadUrl, uploadNameOf } from './uploadLinks';

const DECRYPTED_BYTES = 96 * 1024 * 1024;

type Decrypted = { url: string; blob: Blob };
/** Oldest use first. */
const decrypted = new Map<string, Decrypted>();
let bytes = 0;
/** Goes up when something is forgotten: what was being decrypted meanwhile is not kept. */
let forgotten = 0;

export const mediaCopiesForgotten = (): number => forgotten;

export function keptDecrypted(key: string): Blob | undefined {
	const found = decrypted.get(key);
	if (!found) return undefined;
	decrypted.delete(key);
	decrypted.set(key, found);
	return found.blob;
}

/** `since` is `mediaCopiesForgotten()` from before the file was asked for. */
export function keepDecrypted(key: string, url: string, blob: Blob, since: number): void {
	if (since !== forgotten || blob.size > DECRYPTED_BYTES / 4) return;
	drop(key);
	decrypted.set(key, { url, blob });
	bytes += blob.size;
	for (const oldest of decrypted.keys()) {
		if (bytes <= DECRYPTED_BYTES) break;
		drop(oldest);
	}
}

export function dropDecrypted(key: string): void {
	drop(key);
}

function drop(key: string): void {
	bytes -= decrypted.get(key)?.blob.size ?? 0;
	decrypted.delete(key);
}

/** `/uploads/<name>` of a file address, whatever server it names. */
function pathOf(url: string | null | undefined): string | null {
	const plain = plainUploadUrl(url ?? '').replace(/^https?:\/\/[^/]+/i, '');
	return uploadNameOf(plain) ? plain.replace(/[?#].*$/, '') : null;
}

/** Forget the copies of these files, or all of them. */
export function forgetMediaCopies(urls?: Iterable<string | null | undefined>): void {
	const paths = urls && [...urls].map(pathOf).filter((path): path is string => path !== null);
	if (paths && !paths.length) return;
	forgotten += 1;
	for (const [key, { url }] of decrypted) if (!paths || paths.includes(pathOf(url) ?? '')) drop(key);
	if (typeof navigator === 'undefined') return;
	navigator.serviceWorker?.controller?.postMessage({ type: 'wabi-clear-media-cache', ...(paths && { paths }) });
}

/** The files a message shows, for `forgetMediaCopies`. */
export function filesOf(message: { fileUrl?: string | null; files?: ({ fileUrl?: string | null } | null)[] | null } | null | undefined): (string | null | undefined)[] {
	return message ? [message.fileUrl, ...(message.files ?? []).map((file) => file?.fileUrl)] : [];
}

// Every way a sign-in ends in this window, also one the server or another tab ended.
onAuthSessionCleared(() => forgetMediaCopies());
