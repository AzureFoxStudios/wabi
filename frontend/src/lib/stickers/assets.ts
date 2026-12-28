import { fetchUpload } from '../fileLinks/fetchSigned';
import { packFiles, packs } from './catalog';

const local = new Set(packs.flatMap(packFiles));

/** Read bounded binary assets. Never hand a playlist, redirects or a message URL to an audio element. */
export async function readAsset(path: string, signal: AbortSignal, upload = false): Promise<Blob> {
	if (!upload && !local.has(path)) throw new Error('Unknown sticker file');
	const limit = path.endsWith('.wav') ? 512 * 1024 : 2 * 1024 * 1024;
	const init: RequestInit = { signal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' };
	const response = upload ? await fetchUpload(path, init) : await fetch(path, init);
	const type = response.headers.get('content-type')?.split(';')[0].toLowerCase();
	if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit ||
		!type || !/^(image\/(?:png|jpeg|webp|gif|apng)|audio\/(?:wav|x-wav|wave)|application\/octet-stream)$/.test(type)) {
		await response.body?.cancel();
		throw new Error('Sticker file unavailable');
	}
	const reader = response.body.getReader();
	const parts: BlobPart[] = [];
	let size = 0;
	for (;;) {
		const chunk = await reader.read();
		if (chunk.done) break;
		size += chunk.value.byteLength;
		if (size > limit) {
			await reader.cancel();
			throw new Error('Sticker file is too large');
		}
		parts.push(chunk.value);
	}
	return new Blob(parts, { type });
}
