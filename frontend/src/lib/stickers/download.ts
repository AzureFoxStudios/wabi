import { readAsset } from './assets';
import { packFiles, stickerByName, type Pack } from './catalog';
import { withPlayback } from './webp';

/** The stickers folder can go directly into Settings → Emojis → Add several.
 * Posters and original tracks live separately so selecting all eight WebPs
 * does not also upload each animation's still frame. No server links or tokens. */
export async function downloadPack(pack: Pack, signal: AbortSignal): Promise<void> {
	const remaining = packFiles(pack);
	const { default: JSZip } = await import('jszip');
	const zip = new JSZip();
	const assets = new Map<string, Uint8Array>();
	await Promise.all(Array.from({ length: 3 }, async () => {
		while (remaining.length > 0) {
			const path = remaining.shift()!;
			const file = await readAsset(path, signal);
			assets.set(path, new Uint8Array(await file.arrayBuffer()));
		}
	}));
	const put = (path: string, data: Uint8Array) => {
		zip.file(path, data, { createFolders: false });
		return path;
	};
	const items = pack.items.map(entry => {
		const sticker = stickerByName(entry.name)!;
		const bytes = assets.get(sticker.url)!;
		const cue = sticker.track && assets.get(sticker.track);
		// Attach the same PCM used by Wabi. A desktop WebP viewer can still
		// open the image, and another Wabi server needs only one upload.
		const file = put('stickers/' + entry.name + '.webp',
			cue ? withPlayback(bytes, entry.motion === 'once' ? 1 : 0, cue) : bytes);
		const poster = sticker.poster === sticker.url ? file
			: put('previews/' + entry.name + '.webp', assets.get(sticker.poster)!);
		const audio = cue ? put('audio/' + entry.name + '.wav', cue) : undefined;
		return { ...entry, file, poster, audio };
	});
	zip.file('manifest.json', JSON.stringify({ ...pack, items }, null, 2));
	const blob = await zip.generateAsync({ type: 'blob' });
	if (signal.aborted) return;
	const link = document.createElement('a');
	link.href = URL.createObjectURL(blob);
	link.download = pack.id + '-v' + pack.version + '.zip';
	link.click();
	window.setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}
