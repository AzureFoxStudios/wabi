import { fetchChannel } from '../api/channelAccess';
import { API_TIMEOUT_MS } from '../apiRequest';
import { inTime, lineFailed } from '../channelMembership';
import { withRetries } from '../withRetries';
import type { ProjectMember } from './sharedCards';

/**
 * Who is in a project, for the names on its cards. Without them a card says "Member #9", so a request
 * that fails is asked again with growing pauses, as long as `wanted` says that somebody still waits
 * for it. Null when nobody does or this account may not know.
 */
export async function readProjectPeople(server: string, channelId: string, wanted: () => boolean, pauses = [1000, 3000, 10_000]): Promise<ProjectMember[] | null> {
	return withRetries(async () => {
		if (!wanted()) return null;
		const response = await fetchChannel(channelId, `${server}/api/projects/${encodeURIComponent(channelId)}/members`)
			// Opening the room comes first, and that can be refused as well.
			.catch((error: unknown) => { if (lineFailed(error)) throw error; return null; });
		if (!response || [401, 403, 404].includes(response.status)) return null;
		if (!response.ok) throw new Error(`The people of a project: ${response.status}`);
		const { members } = await inTime<{ members?: ProjectMember[] }>(response.json(), API_TIMEOUT_MS);
		return wanted() && Array.isArray(members) ? members : null;
	}, pauses);
}
