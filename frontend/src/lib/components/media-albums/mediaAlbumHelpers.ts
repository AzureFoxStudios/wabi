import { listedPicture } from '$lib/listedPicture';
import { signUploadUrl } from '$lib/fileLinks/uploadLinkStore';
import { getServerUrl } from '$lib/serverUrl';
import type { MediaAlbum, MediaAlbumItem } from '$lib/api/albums';

export type AlbumItemSortMode = 'manual' | 'newest' | 'oldest' | 'name';
export type AlbumItemViewMode = 'list' | 'grid';

interface AlbumViewPrefs {
	sortMode: AlbumItemSortMode;
	viewMode: AlbumItemViewMode;
}

const ALBUM_VIEW_PREFS_KEY = 'wabi.mediaAlbums.viewPrefs.v1';

export function sanitizeAlbumSortMode(value: unknown): AlbumItemSortMode {
	if (value === 'manual') return 'manual';
	if (value === 'oldest') return 'oldest';
	if (value === 'name') return 'name';
	return 'newest';
}

export function sanitizeAlbumViewMode(value: unknown): AlbumItemViewMode {
	if (value === 'list') return 'list';
	return 'grid';
}

function safeReadAlbumViewPrefsMap(): Record<string, AlbumViewPrefs> {
	if (typeof window === 'undefined') return {};
	try {
		const raw = window.localStorage.getItem(ALBUM_VIEW_PREFS_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw) as Record<string, Partial<AlbumViewPrefs>>;
		const sanitized: Record<string, AlbumViewPrefs> = {};
		for (const [key, value] of Object.entries(parsed || {})) {
			if (!key) continue;
			sanitized[key] = {
				sortMode: sanitizeAlbumSortMode(value?.sortMode),
				viewMode: sanitizeAlbumViewMode(value?.viewMode)
			};
		}
		return sanitized;
	} catch {
		return {};
	}
}

function safeWriteAlbumViewPrefsMap(map: Record<string, AlbumViewPrefs>): void {
	if (typeof window === 'undefined') return;
	try {
		window.localStorage.setItem(ALBUM_VIEW_PREFS_KEY, JSON.stringify(map));
	} catch {
		// best-effort persistence
	}
}

export function readScopeViewPreferences(scopeKey: string): AlbumViewPrefs | null {
	if (!scopeKey) return null;
	return safeReadAlbumViewPrefsMap()[scopeKey] || null;
}

export function writeScopeViewPreferences(scopeKey: string, prefs: AlbumViewPrefs): void {
	if (!scopeKey) return;
	const map = safeReadAlbumViewPrefsMap();
	map[scopeKey] = {
		sortMode: sanitizeAlbumSortMode(prefs.sortMode),
		viewMode: sanitizeAlbumViewMode(prefs.viewMode)
	};
	safeWriteAlbumViewPrefsMap(map);
}

export function sortAlbumsForDisplay(nextAlbums: MediaAlbum[]): MediaAlbum[] {
	return nextAlbums
		.slice()
		.sort((a, b) => {
			if (a.isFeatured !== b.isFeatured) {
				return a.isFeatured ? -1 : 1;
			}
			return b.updatedAt - a.updatedAt;
		});
}

export function formatTimestamp(timestamp: number, locale: string): string {
	return timestamp ? new Date(timestamp).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) : '';
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export function resolveAlbumAssetUrl(attachmentUrl: string): string {
	if (!attachmentUrl) return '';
	if (attachmentUrl.startsWith('data:')) return attachmentUrl;
	if (attachmentUrl.startsWith('http://') || attachmentUrl.startsWith('https://')) {
		try {
			const absoluteUrl = new URL(attachmentUrl);
			const isLocalAsset =
				(absoluteUrl.hostname === 'localhost' || absoluteUrl.hostname === '127.0.0.1') &&
				(
					absoluteUrl.pathname.startsWith('/uploads/') ||
					/^\/api\/whiteboard\/boards\/[^/]+\/files\//.test(absoluteUrl.pathname)
				);
			if (isLocalAsset) {
				return signUploadUrl(`${getServerUrl()}${absoluteUrl.pathname}${absoluteUrl.search}${absoluteUrl.hash}`);
			}
		} catch {
			// fall through to original URL
		}
		return attachmentUrl;
	}
	const normalizedPath = attachmentUrl.startsWith('/') ? attachmentUrl : `/${attachmentUrl}`;
	return signUploadUrl(`${getServerUrl()}${normalizedPath}`);
}

/** What a list, a cover or a strip shows of a picture. */
export const listedAlbumPicture = (item: MediaAlbumItem): string => listedPicture(resolveAlbumAssetUrl(item.attachmentUrl), item);

export function isImageAlbumItem(item: MediaAlbumItem): boolean {
	const mime = (item.attachmentMime || '').toLowerCase();
	// The type decides where there is one: a title can end like a file name of another kind.
	return mime.startsWith('image/') || !mime.startsWith('video/') && /\.(avif|bmp|gif|heic|jpe?g|png|svg|webp)$/i.test(item.attachmentName);
}

export function isVideoAlbumItem(item: MediaAlbumItem): boolean {
	const mime = (item.attachmentMime || '').toLowerCase();
	return mime.startsWith('video/') || !mime.startsWith('image/') && /\.(m4v|mov|mp4|ogv|webm)$/i.test(item.attachmentName);
}

/** What sort of file it is: a text key for the sorts that have a word, otherwise the ending of its name. */
export function albumItemKind(item: MediaAlbumItem): { key?: string; name: string } {
	if (isImageAlbumItem(item)) return { key: 'media_albums.kind_image', name: '' };
	if (isVideoAlbumItem(item)) return { key: 'media_albums.kind_video', name: '' };
	if ((item.attachmentMime || '').startsWith('audio/')) return { key: 'media_albums.kind_audio', name: '' };
	const ending = /\.([a-z0-9]{1,8})$/i.exec(item.attachmentName)?.[1];
	return ending ? { name: ending.toUpperCase() } : { key: 'media_albums.kind_file', name: '' };
}
