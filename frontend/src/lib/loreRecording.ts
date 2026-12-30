/**
 * A finished call recording can be put into the recordings room of this server, when the person
 * presses for it, every time anew. The server says which room that is and who can open it, so the
 * button can say so too. This is the only place where recording touches Lore; a server without it, or
 * a person who may not send there, gets no button.
 */
import { fetchWithTimeout } from './api/utils';
import { uploadTimeoutMs } from './apiRequest';
import { loreUrl } from './api/lore';
import { getAuthToken } from './authSession';

export interface RecordingsRoom {
	channelId: string;
	name: string;
	/** Who can open it: at least this rank and, if roles are named, one of them. Both empty: everybody here. */
	minRole: string | null;
	/** A hidden role has no name (null). */
	roles: (string | null)[];
}

const headers = () => ({ Authorization: `Bearer ${getAuthToken() ?? ''}` });

/** Null: there is no such room here, or not for this person. */
export async function recordingsRoom(): Promise<RecordingsRoom | null> {
	if (!getAuthToken()) return null;
	try {
		const response = await fetchWithTimeout(loreUrl('/recordings'), { headers: headers() });
		if (!response.ok) return null;
		const room = (await response.json()) as Partial<RecordingsRoom>;
		return room.channelId && room.name ? { channelId: room.channelId, name: room.name, minRole: room.minRole ?? null, roles: room.roles ?? [] } : null;
	} catch {
		return null;
	}
}

/** Throws when it did not arrive. The file is read from the device while it goes out, not all at once. */
export async function putIntoRecordings(blob: Blob, fileName: string): Promise<void> {
	const about = new URLSearchParams({ filename: fileName, message: `Call recording ${fileName}` });
	const response = await fetchWithTimeout(`${loreUrl('/recordings')}?${about}`, {
		method: 'POST',
		headers: { ...headers(), 'Content-Type': 'application/octet-stream' },
		body: blob,
		timeoutMs: uploadTimeoutMs(blob.size)
	});
	if (!response.ok) throw new Error(`The recordings room said ${response.status}`);
}
