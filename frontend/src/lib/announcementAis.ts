/**
 * The AIs that may post in one announcement channel. The server says who can be picked (its own
 * AIs that are in the channel and switched on) and enforces it (`server_center.rs`).
 */
export type AnnouncementAi = { id: number; name: string; allowed: boolean };
type Place = { server: string; token: string; fetch?: typeof fetch };

async function ask(place: Place, channel: string, init: RequestInit = {}): Promise<AnnouncementAi[] | null> {
	const response = await (place.fetch ?? fetch)(`${place.server}/api/server-center/announcement-ais/${encodeURIComponent(channel)}`, {
		...init,
		credentials: 'include',
		headers: { Authorization: `Bearer ${place.token}`, 'Content-Type': 'application/json' }
	});
	if (response.status === 404) return null;
	const body = (await response.json().catch(() => null)) as { ais?: unknown } | null;
	if (!response.ok || !Array.isArray(body?.ais)) throw new Error(`announcement AIs: ${response.status}`);
	return body.ais.map((ai: Record<string, unknown>) => {
		// A list with holes would look as if nobody may post.
		if (typeof ai?.id !== 'number') throw new Error('announcement AIs: unclear answer');
		return { id: ai.id, name: String(ai.name || ai.id), allowed: ai.allowed === true };
	});
}

/** null: an older server, which lets no AI post in these channels. */
export const loadAnnouncementAis = (place: Place, channel: string) => ask(place, channel);

export const pickedIds = (ais: AnnouncementAi[]): number[] => ais.filter((ai) => ai.allowed).map((ai) => ai.id);

export const samePicked = (a: number[], b: number[]): boolean => a.length === b.length && a.every((id) => b.includes(id));

/** Only what this screen changed: what somebody else took away meanwhile stays away. */
export async function saveAnnouncementAis(place: Place, channel: string, before: number[], wanted: number[]): Promise<AnnouncementAi[]> {
	const change = { add: wanted.filter((id) => !before.includes(id)), remove: before.filter((id) => !wanted.includes(id)) };
	const saved = await ask(place, channel, { method: 'PUT', body: JSON.stringify(change) });
	if (!saved) throw new Error('announcement AIs: the channel is gone');
	return saved;
}
