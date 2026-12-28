import type { Emoji } from '../socket-types';
import parcelPals from './parcel-pals.json';

export interface Pack {
	id: string;
	title: string;
	artist: string;
	version: number;
	items: {
		id: string;
		name: string;
		title: string;
		tags: string[];
		motion: string;
		durationMs?: number;
		sound?: boolean;
	}[];
}

export interface Sticker extends Emoji {
	type: 'sticker';
	pack: string;
	motion: 'loop' | 'once' | 'still';
	durationMs: number;
	poster: string;
	track?: string;
	tags: string[];
}

// Only manifests shipped in this build may choose tracks. A message can identify
// a catalog entry but can never supply an audio address, path, or playback policy.
export const packs: readonly Pack[] = [parcelPals];

export function loadPacks(manifests: readonly Pack[]): Sticker[] {
	const keys = new Set<string>();
	const entries: Sticker[] = [];
	const safeId = /^[a-z][a-z0-9_-]{0,47}$/;
	for (const pack of manifests) {
		if (!safeId.test(pack.id) || keys.has(pack.id)) throw new Error('Invalid or duplicate sticker pack');
		keys.add(pack.id);
		for (const item of pack.items) {
			const { name, id, motion, durationMs = 0 } = item;
			const base = '/stickers/' + pack.id + '/' + id;
			if (!safeId.test(id) || !safeId.test(name) || keys.has(base) || keys.has(name) ||
				(motion !== 'loop' && motion !== 'once' && motion !== 'still') ||
				!Number.isSafeInteger(durationMs) || durationMs > 10000 ||
				(motion === 'still' ? durationMs !== 0 || item.sound : durationMs < 100)) throw new Error('Invalid sticker definition');
			keys.add(base);
			keys.add(name);
			entries.push({
				id: name, name, displayName: item.title, artist: pack.artist, type: 'sticker', source: 'default',
				category: pack.title, isCustom: false, pack: pack.id, tags: item.tags,
				url: base + '.webp', poster: base + (motion === 'still' ? '.webp' : '-still.webp'),
				motion, durationMs, track: item.sound ? base + '.wav' : undefined
			});
		}
	}
	return entries;
}

export const bundledStickers = loadPacks(packs);
const byName = new Map(bundledStickers.map(sticker => [sticker.name, sticker]));

export function bundledSticker(name?: string, url?: string) {
	const item = name && byName.get(name);
	return item && item.url === url ? item : undefined;
}

export function stickerByName(name: string) {
	return byName.get(name);
}

/** A server can have a sticker and a pack with exactly the same name. */
export function stickerToken(item: Emoji): string {
	const custom = item.isCustom || item.source === 'custom';
	const prefix = custom && stickerByName(item.name) ? 'sticker/custom/' : 'sticker/';
	return ':' + prefix + item.name + ':';
}

/** How the words of a message name its picture: `:name:`, or as a sticker, `:sticker/name:`. Anything else is said in words. */
export function namesPicture(text: string, name: string): 'emote' | 'sticker' | null {
	const words = text.trim();
	if (words === `:${name}:`) return 'emote';
	return words === `:sticker/${name}:` || words === `:sticker/custom/${name}:` ? 'sticker' : null;
}

export function stickerPoster(item: Emoji) {
	return bundledSticker(item.name, item.url)?.poster ?? item.url;
}

export function packFiles(pack: Pack): string[] {
	if (!packs.includes(pack)) throw new Error('Unknown sticker pack');
	const paths = bundledStickers.filter(entry => entry.pack === pack.id)
		.flatMap(item => item.track ? [item.url, item.poster, item.track] : [item.url, item.poster]);
	return [...new Set(paths)];
}
