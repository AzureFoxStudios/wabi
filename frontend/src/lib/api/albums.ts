import { getApiBase, fetchWithTimeout } from './utils';
import { fetchChannel } from './channelAccess';
import { whenServerHasTime } from './busyServer';
import { accountTokenSubject, API_TIMEOUT_MS, PATIENT_TIMEOUT_MS } from '../apiRequest';
import { getAuthToken } from '../authSession';
import { inTime } from '../channelMembership';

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
	/** Its first few entries, for the cover. A server from before that sends none. */
	previewItems?: MediaAlbumItem[];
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

/** A request about an album that failed, with the status it was answered with. */
export class MediaAlbumApiError extends Error {
	constructor(message: string, readonly status: number) {
		super(message);
		this.name = 'MediaAlbumApiError';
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
		itemCount: Number(raw?.itemCount ?? raw?.item_count ?? 0),
		previewItems: Array.isArray(raw?.preview_items) ? raw.preview_items.map(normalizeAlbumItem) : undefined
	};
}

/** How long the rest of an answer may take once it has begun: a list on a weak line needs longer than one entry. */
export const albumAnswer = { within: API_TIMEOUT_MS, listWithin: PATIENT_TIMEOUT_MS };

/** What the server answered, or an error that knows the status. The body is read once: a second reading finds nothing. */
async function answer(res: Response, failed: string, within = albumAnswer.within): Promise<Record<string, any>> {
	const text = await inTime(res.text(), within).catch(() => '');
	let body: Record<string, any> | null = null;
	try { body = JSON.parse(text); } catch { /* something on the way answered instead of the server */ }
	if (!res.ok) throw new MediaAlbumApiError(typeof body?.error === 'string' && body.error ? body.error : failed, res.status);
	if (body && typeof body === 'object') return body;
	console.error(`[albums] ${failed}: ${res.status} without JSON`, text.slice(0, 500));
	throw new MediaAlbumApiError(failed, res.status);
}

/** The same for an answer that has to bring one album or one entry. */
async function answered(res: Response, what: 'album' | 'item', failed: string): Promise<any> {
	const found = (await answer(res, failed))[what];
	if (!found?.id) throw new MediaAlbumApiError(failed, res.status);
	return found;
}

/** What ends the waiting: Stop, or whoever asked is gone. */
interface WhileWanted { signal?: AbortSignal; isCurrent?: () => boolean }

/** A sign-in belongs to one server and one account. Says whether both are still the ones from when this was called. */
function sameSession(): () => boolean {
	const server = getApiBase();
	const account = () => accountTokenSubject(getAuthToken(server));
	const before = account();
	return () => getApiBase() === server && account() === before;
}

/** With `wanted`, a request the server has no time for is sent again, as long as it is still wanted and this sign-in still counts. Without it the first answer stands. */
async function send(ask: () => Promise<Response>, wanted?: WhileWanted): Promise<Response> {
	if (!wanted) return ask();
	const same = sameSession();
	return whenServerHasTime(async () => {
		if (wanted.signal?.aborted || wanted.isCurrent?.() === false || !same()) throw new Error('Upload context changed');
		return ask();
	}, wanted.signal);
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
	limit = 100,
	signal?: AbortSignal
): Promise<MediaAlbum[]> {
	// Albums made while uploading in a group used to be filed under 'channel', and the server lists one word
	// at a time. Both have to answer: with half a list an album that exists looks like it is gone.
	const words: MediaAlbumScopeType[] = scopeType === 'dm' && !/^dm[-_]/.test(scopeId) ? ['dm', 'channel'] : [scopeType];
	const lists = await Promise.all(words.map((word) => listAlbumsFiledUnder(token, word, scopeId, limit, signal)));
	if (lists.length === 1) return lists[0];
	const albums = [...new Map(lists.flat().map((album) => [album.id, album])).values()];
	return albums.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

async function listAlbumsFiledUnder(
	token: string,
	scopeType: MediaAlbumScopeType,
	scopeId: string,
	limit: number,
	signal?: AbortSignal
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
		},
		signal
	});
	const { albums } = await answer(res, 'Failed to list media albums', albumAnswer.listWithin);
	// An answer without a list is not a room without albums.
	if (!Array.isArray(albums)) throw new MediaAlbumApiError('Invalid list of media albums', res.status);
	return albums.map(normalizeAlbum);
}

/** The room an album is in, or null when this account finds no such album. Throws when nobody could say. */
export async function findAlbumRoom(token: string, albumId: string): Promise<string | null> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/albums/${encodeURIComponent(albumId)}`, {
		headers: {
			Authorization: `Bearer ${token}`
		}
	});
	if (res.status === 403 || res.status === 404) return null;
	const album = normalizeAlbum(await answered(res, 'album', 'Failed to find the media album'));
	return album.scopeType === 'channel' && album.scopeId ? album.scopeId : null;
}

/** A look whether this album is there. Fails with the server's status, or without one when no answer comes within a few seconds. The pictures in it are not asked for. */
export async function checkMediaAlbum(token: string, albumId: number, signal?: AbortSignal): Promise<void> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/albums/${albumId}`, {
		headers: {
			Authorization: `Bearer ${token}`
		},
		timeoutMs: 5000,
		signal
	});
	void res.body?.cancel().catch(() => {});
	if (!res.ok) throw new MediaAlbumApiError('Failed to find the media album', res.status);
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
	return normalizeAlbum(await answered(res, 'album', 'Failed to create media album'));
}

export async function listMediaAlbumItems(
	token: string,
	albumId: number,
	limit = 300,
	wanted?: WhileWanted
): Promise<{ album: MediaAlbum; items: MediaAlbumItem[] }> {
	const params = new URLSearchParams({ limit: String(limit) });
	const res = await send(() => fetchWithTimeout(`${getApiBase()}/api/albums/${albumId}/items?${params.toString()}`, {
		method: 'GET',
		headers: {
			Authorization: `Bearer ${token}`
		},
		signal: wanted?.signal
	}), wanted);
	const { album, items } = await answer(res, 'Failed to list media album items', albumAnswer.listWithin);
	if (!Array.isArray(items)) throw new MediaAlbumApiError('Invalid list of media album items', res.status);
	return { album: normalizeAlbum(album), items: items.map(normalizeAlbumItem) };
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
	wanted: WhileWanted = {}
): Promise<MediaAlbumItem> {
	const same = sameSession();
	// Many pictures at once are added one after the other, fast enough to meet the server's limit.
	const res = await send(() => fetchWithTimeout(`${getApiBase()}/api/albums/${albumId}/items`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify(payload)
	}), wanted);
	const item = normalizeAlbumItem(await answered(res, 'item', 'Failed to add media album item'));
	if (payload.spoiler && !item.spoiler) {
		// A server from before single spoilers ignores the wish: better no picture than a bare one.
		if (same()) await deleteMediaAlbumItem(token, albumId, item.id, {}).catch(() => {});
		throw new Error('This server cannot cover a single picture yet, so it was not added.');
	}
	return item;
}

/** Cover one picture as a spoiler, or uncover it, for everybody. */
export async function setMediaAlbumItemSpoiler(token: string, albumId: number, itemId: number, spoiler: boolean, wanted?: WhileWanted): Promise<MediaAlbumItem> {
	const res = await send(() => fetchWithTimeout(`${getApiBase()}/api/albums/${albumId}/items/${itemId}/spoiler`, {
		method: 'PUT',
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({ spoiler })
	}), wanted);
	return normalizeAlbumItem(await answered(res, 'item', 'Failed to change the spoiler mark'));
}

/** Another name and caption for an entry of one's own. An empty caption takes it away. */
export async function setMediaAlbumItemWords(token: string, albumId: number, itemId: number, words: { name: string; caption: string | null }, wanted?: WhileWanted): Promise<MediaAlbumItem> {
	const res = await send(() => fetchWithTimeout(`${getApiBase()}/api/albums/${albumId}/items/${itemId}/words`, {
		method: 'PUT',
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({ attachmentName: words.name, caption: words.caption })
	}), wanted);
	return normalizeAlbumItem(await answered(res, 'item', 'Failed to change the title and caption'));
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
	const { items } = await answer(res, 'Failed to reorder media album items');
	if (!Array.isArray(items)) throw new MediaAlbumApiError('Invalid list of media album items', res.status);
	return items.map(normalizeAlbumItem);
}

export async function deleteMediaAlbum(token: string, albumId: number): Promise<void> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/albums/${albumId}`, {
		method: 'DELETE',
		headers: {
			Authorization: `Bearer ${token}`
		}
	});
	if (!res.ok) await answer(res, 'Failed to delete media album');
}

export async function deleteMediaAlbumItem(token: string, albumId: number, itemId: number, wanted?: WhileWanted): Promise<void> {
	const res = await send(() => fetchWithTimeout(`${getApiBase()}/api/albums/${albumId}/items/${itemId}`, {
		method: 'DELETE',
		headers: {
			Authorization: `Bearer ${token}`
		}
	}), wanted);
	if (!res.ok) await answer(res, 'Failed to delete media album item');
}
