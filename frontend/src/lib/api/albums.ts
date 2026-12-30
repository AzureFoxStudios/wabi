import { getApiBase, fetchWithTimeout, safeJsonParse } from './utils';
import { fetchChannel } from './channelAccess';
import { whenServerHasTime } from './busyServer';
import { getStoredDbUserId } from '../authSession';

export type MediaAlbumScopeType = 'channel' | 'dm';

export interface MediaAlbum {
	id: number;
	scopeType: MediaAlbumScopeType;
	scopeId: string;
	name: string;
	createdBy: number;
	createdAt: number;
	updatedAt: number;
	isFeatured: boolean;
	itemCount: number;
}

export interface MediaAlbumItem {
	id: number;
	albumId: number;
	attachmentUrl: string;
	attachmentName: string;
	attachmentSize: number | null;
	attachmentMime: string | null;
	messageId: string | null;
	caption: string | null;
	sortOrder: number;
	uploadedBy: number;
	/** Who put it in the album; null for an item from before that was recorded. */
	addedBy: number | null;
	uploadedAt: number;
	/** Shown covered until somebody opens it. */
	spoiler: boolean;
}

export type MediaAlbumErrorCode = 'ALBUM_UPLOAD_SIZE_LIMIT' | 'ALBUM_UPLOAD_RATE_LIMIT_USER' | 'ALBUM_UPLOAD_RATE_LIMIT_SCOPE';

export class MediaAlbumApiError extends Error {
	status: number;
	code: string | null;
	retryAfterSeconds: number | null;
	details: Record<string, any> | null;

	constructor(
		message: string,
		opts: {
			status: number;
			code?: string | null;
			retryAfterSeconds?: number | null;
			details?: Record<string, any> | null;
		}
	) {
		super(message);
		this.name = 'MediaAlbumApiError';
		this.status = opts.status;
		this.code = opts.code ?? null;
		this.retryAfterSeconds = opts.retryAfterSeconds ?? null;
		this.details = opts.details ?? null;
	}
}

function microsToMillis(value: unknown): number {
	const numeric = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(numeric) || numeric <= 0) return 0;
	return numeric > 10_000_000_000 ? Math.round(numeric / 1000) : Math.round(numeric);
}

function normalizeAlbum(raw: any): MediaAlbum {
	return {
		id: raw?.id,
		scopeType: raw?.scopeType ?? raw?.scope_type,
		scopeId: raw?.scopeId ?? raw?.scope_id,
		name: typeof raw?.name === 'string' ? raw.name : 'Untitled album',
		createdBy: raw?.createdBy ?? raw?.owner_user_id ?? 0,
		createdAt: microsToMillis(raw?.createdAt ?? raw?.created_at),
		updatedAt: microsToMillis(raw?.updatedAt ?? raw?.updated_at ?? raw?.createdAt ?? raw?.created_at),
		isFeatured: Boolean(raw?.isFeatured ?? raw?.is_featured),
		itemCount: Number(raw?.itemCount ?? raw?.item_count ?? 0)
	};
}

export function normalizeAlbumItem(raw: any): MediaAlbumItem {
	return {
		id: raw?.id,
		albumId: raw?.albumId ?? raw?.album_id,
		attachmentUrl: raw?.attachmentUrl ?? raw?.attachment_url ?? '',
		attachmentName: raw?.attachmentName ?? raw?.attachment_name ?? 'Untitled file',
		attachmentSize: raw?.attachmentSize ?? raw?.attachment_size ?? null,
		attachmentMime: raw?.attachmentMime ?? raw?.attachment_mime ?? null,
		messageId: raw?.messageId ?? raw?.message_id ?? null,
		caption: raw?.caption ?? null,
		sortOrder: Number(raw?.sortOrder ?? raw?.sort_order ?? 0),
		uploadedBy: raw?.uploadedBy ?? raw?.uploaded_by ?? 0,
		addedBy: raw?.addedBy ?? raw?.added_by ?? null,
		uploadedAt: microsToMillis(raw?.uploadedAt ?? raw?.createdAt ?? raw?.created_at),
		spoiler: raw?.spoiler === true
	};
}

export async function listMediaAlbums(
	token: string,
	scopeType: MediaAlbumScopeType,
	scopeId: string,
	limit = 100
): Promise<MediaAlbum[]> {
	// Albums made while uploading in a group used to be filed under 'channel', and the server lists one word
	// at a time. Both have to answer: with half a list an album that exists looks like it is gone.
	const words: MediaAlbumScopeType[] = scopeType === 'dm' && !/^dm[-_]/.test(scopeId) ? ['dm', 'channel'] : [scopeType];
	const lists = await Promise.all(words.map((word) => listAlbumsFiledUnder(token, word, scopeId, limit)));
	if (lists.length === 1) return lists[0];
	const albums = [...new Map(lists.flat().map((album) => [album.id, album])).values()];
	return albums.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

async function listAlbumsFiledUnder(
	token: string,
	scopeType: MediaAlbumScopeType,
	scopeId: string,
	limit: number
): Promise<MediaAlbum[]> {
	const params = new URLSearchParams({
		scopeType,
		scopeId,
		limit: String(limit)
	});
	const res = await fetchChannel(scopeId, `${getApiBase()}/api/albums?${params.toString()}`, {
		method: 'GET',
		headers: {
			Authorization: `Bearer ${token}`
		}
	});
	if (!res.ok) {
		const error = (await safeJsonParse(res)) as Record<string, any>;
		throw new MediaAlbumApiError(error.error || 'Failed to list media albums', { status: res.status });
	}
	let data: unknown;
	try {
		data = await res.json();
	} catch (err) {
		const text = await res.text().catch(() => '<empty>');
		console.error('[listMediaAlbums] Server returned non-JSON:', res.status, text.slice(0, 500));
		throw new Error(`Server returned invalid JSON (${res.status}). Check console for details.`);
	}
	// An answer without a list is not a room without albums.
	if (!Array.isArray((data as any)?.albums)) throw new Error('Invalid response from server while listing media albums');
	return (data as any).albums.map(normalizeAlbum);
}

/** The room an album is in, or null when this account finds no such album. Throws when nobody could say. */
export async function findAlbumRoom(token: string, albumId: string): Promise<string | null> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/albums/${encodeURIComponent(albumId)}`, {
		headers: {
			Authorization: `Bearer ${token}`
		}
	});
	if (res.status === 403 || res.status === 404) return null;
	if (!res.ok) throw new MediaAlbumApiError('Failed to find the media album', { status: res.status });
	const album = normalizeAlbum((await res.json())?.album);
	return album.scopeType === 'channel' && album.scopeId ? album.scopeId : null;
}

export async function createMediaAlbum(
	token: string,
	payload: { scopeType: MediaAlbumScopeType; scopeId: string; name: string }
): Promise<MediaAlbum> {
	const res = await fetchChannel(payload.scopeId, `${getApiBase()}/api/albums`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify(payload)
	});
	if (!res.ok) {
		const error = (await safeJsonParse(res)) as Record<string, any>;
		throw new MediaAlbumApiError(error.error || 'Failed to create media album', { status: res.status });
	}
	try {
		const data = await res.json();
		return normalizeAlbum(data.album);
	} catch {
		throw new Error('Invalid response from server while creating media album');
	}
}

export async function listMediaAlbumItems(
	token: string,
	albumId: number,
	limit = 300
): Promise<{ album: MediaAlbum; items: MediaAlbumItem[] }> {
	const params = new URLSearchParams({ limit: String(limit) });
	const res = await fetchWithTimeout(`${getApiBase()}/api/albums/${albumId}/items?${params.toString()}`, {
		method: 'GET',
		headers: {
			Authorization: `Bearer ${token}`
		}
	});
	if (!res.ok) {
		const error = (await safeJsonParse(res)) as Record<string, any>;
		throw new Error(error.error || 'Failed to list media album items');
	}
	try {
		const data = await res.json();
		return {
			album: normalizeAlbum(data.album),
			items: data.items.map(normalizeAlbumItem)
		};
	} catch {
		throw new Error('Invalid response from server while listing media album items');
	}
}

export async function addMediaAlbumItem(
	token: string,
	albumId: number,
	payload: {
		attachmentUrl: string;
		attachmentName: string;
		attachmentSize?: number | null;
		attachmentMime?: string | null;
		messageId?: string | null;
		caption?: string | null;
		spoiler?: boolean;
	},
	/** Asked before every try: Stop, or whoever asked is gone. */
	wanted: { signal?: AbortSignal; isCurrent?: () => boolean } = {}
): Promise<MediaAlbumItem> {
	// This sign-in belongs to this server and account: a later try must not take it to another one.
	const server = getApiBase();
	const account = getStoredDbUserId(server);
	// Many pictures at once are added one after the other, fast enough to meet the server's limit.
	const res = await whenServerHasTime(async () => {
		if (wanted.signal?.aborted || wanted.isCurrent?.() === false || getApiBase() !== server || getStoredDbUserId(server) !== account) {
			throw new Error('Upload context changed');
		}
		return fetchWithTimeout(`${server}/api/albums/${albumId}/items`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${token}`,
				'Content-Type': 'application/json'
			},
			body: JSON.stringify(payload)
		});
	}, wanted.signal);
	if (!res.ok) {
		const payload = await res.json().catch(() => ({} as Record<string, any>));
		const code = typeof payload.code === 'string' ? payload.code : null;
		const retryAfterSeconds =
			typeof payload.retryAfterSeconds === 'number' && Number.isFinite(payload.retryAfterSeconds)
				? payload.retryAfterSeconds
				: null;
		const details =
			payload.details && typeof payload.details === 'object'
				? (payload.details as Record<string, any>)
				: null;
		let message = typeof payload.error === 'string' ? payload.error : 'Failed to add media album item';
		if (retryAfterSeconds !== null && retryAfterSeconds > 0) {
			message = `${message} Try again in ${retryAfterSeconds}s.`;
		}
		throw new MediaAlbumApiError(message, {
			status: res.status,
			code,
			retryAfterSeconds,
			details
		});
	}
	const data = await res.json();
	const item = normalizeAlbumItem(data.item);
	if (payload.spoiler && !item.spoiler) {
		// A server from before single spoilers ignores the wish: better no picture than a bare one.
		await deleteMediaAlbumItem(token, albumId, item.id).catch(() => {});
		throw new Error('This server cannot cover a single picture yet, so it was not added.');
	}
	return item;
}

/** Cover one picture as a spoiler, or uncover it, for everybody. */
export async function setMediaAlbumItemSpoiler(token: string, albumId: number, itemId: number, spoiler: boolean): Promise<MediaAlbumItem> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/albums/${albumId}/items/${itemId}/spoiler`, {
		method: 'PUT',
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({ spoiler })
	});
	if (!res.ok) {
		const error = (await safeJsonParse(res)) as Record<string, any>;
		throw new Error(error.error || 'Failed to change the spoiler mark');
	}
	return normalizeAlbumItem((await res.json()).item);
}

/** Another name and caption for an entry of one's own. An empty caption takes it away. */
export async function setMediaAlbumItemWords(token: string, albumId: number, itemId: number, words: { name: string; caption: string | null }): Promise<MediaAlbumItem> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/albums/${albumId}/items/${itemId}/words`, {
		method: 'PUT',
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({ attachmentName: words.name, caption: words.caption })
	});
	if (!res.ok) {
		const error = (await safeJsonParse(res)) as Record<string, any>;
		throw new MediaAlbumApiError(error.error || 'Failed to change the title and caption', { status: res.status });
	}
	return normalizeAlbumItem((await res.json()).item);
}

export async function reorderMediaAlbumItems(token: string, albumId: number, itemIds: number[]): Promise<MediaAlbumItem[]> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/albums/${albumId}/items/reorder`, {
		method: 'PUT',
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({ itemIds })
	});
	if (!res.ok) {
		const error = (await safeJsonParse(res)) as Record<string, any>;
		throw new Error(error.error || 'Failed to reorder media album items');
	}
	const data = await res.json();
	return Array.isArray(data.items) ? data.items.map(normalizeAlbumItem) : [];
}

export async function deleteMediaAlbum(token: string, albumId: number): Promise<void> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/albums/${albumId}`, {
		method: 'DELETE',
		headers: {
			Authorization: `Bearer ${token}`
		}
	});
	if (!res.ok) {
		const error = (await safeJsonParse(res)) as Record<string, any>;
		throw new Error(error.error || 'Failed to delete media album');
	}
}

export async function deleteMediaAlbumItem(token: string, albumId: number, itemId: number): Promise<void> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/albums/${albumId}/items/${itemId}`, {
		method: 'DELETE',
		headers: {
			Authorization: `Bearer ${token}`
		}
	});
	if (!res.ok) {
		const error = (await safeJsonParse(res)) as Record<string, any>;
		throw new MediaAlbumApiError(error.error || 'Failed to delete media album item', { status: res.status });
	}
}
