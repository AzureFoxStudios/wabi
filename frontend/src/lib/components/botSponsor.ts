/**
 * Which member pays for a bot, and whether they share it with this Project. The owner marks a bot,
 * only the marked member shares it (`bot_sponsor.rs`). What cannot be read is shown as not shared,
 * without a control.
 */
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
export type Place = { server: string; token: string; fetch?: Fetcher };
export type SponsorEntry = { botUserId: number; sponsorUserId: number; sponsorName: string; sharedProjectIds: string[] };
export type SponsorMember = { id: number; name: string; isBot: boolean };
export type SponsorRow = {
	bot: SponsorMember;
	/** Null: no member is marked, so everybody in its Projects may use it. */
	sponsor: { id: number; name: string } | null;
	shared: boolean;
	canPickSponsor: boolean;
	canShare: boolean;
};

/** The server answered and said no. Its words are for people. */
export class SponsorError extends Error {
	constructor(readonly status: number, message: string) { super(message); }
}

async function call({ server, token, fetch: fetcher = fetch }: Place, path: string, body?: object): Promise<unknown> {
	const response = await fetcher(`${server}/api/bot/${path}`, {
		method: body ? 'POST' : 'GET',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
		...(body ? { body: JSON.stringify(body) } : {})
	});
	const answer = await response.json().catch(() => null) as { error?: unknown } | null;
	if (!response.ok) throw new SponsorError(response.status, typeof answer?.error === 'string' ? answer.error : '');
	return answer;
}

const isEntry = (value: unknown): value is SponsorEntry => {
	const entry = value as Partial<SponsorEntry> | null;
	return typeof entry?.botUserId === 'number' && typeof entry.sponsorUserId === 'number'
		&& Array.isArray(entry.sharedProjectIds) && entry.sharedProjectIds.every((id) => typeof id === 'string');
};

/** The owner gets every mark, a member those that name them. */
export async function loadSponsors(place: Place): Promise<SponsorEntry[]> {
	const found = (await call(place, 'sponsors') as { sponsors?: unknown } | null)?.sponsors;
	if (!Array.isArray(found) || !found.every(isEntry)) throw new SponsorError(0, '');
	return found;
}
export const setSponsor = (place: Place, botUserId: number, sponsorUserId: number | null) => call(place, 'sponsor', { botUserId, sponsorUserId });
export const setShared = (place: Place, botUserId: number, channelId: string, shared: boolean) => call(place, 'sponsor/share', { botUserId, channelId, shared });
export const resetSponsors = (place: Place) => call(place, 'sponsors/reset', {});

/** The bots of this Project this person can do something about. `entries` is null while unknown. */
export function sponsorRows(entries: SponsorEntry[] | null, members: SponsorMember[], channelId: string, me: number | null, isOwner: boolean): SponsorRow[] {
	if (!entries || me === null) return [];
	return members.filter((member) => member.isBot).map((bot): SponsorRow => {
		const entry = entries.find((found) => found.botUserId === bot.id);
		return {
			bot,
			sponsor: entry ? { id: entry.sponsorUserId, name: entry.sponsorName || `#${entry.sponsorUserId}` } : null,
			shared: entry?.sharedProjectIds.includes(channelId) ?? false,
			canPickSponsor: isOwner,
			canShare: entry?.sponsorUserId === me
		};
	}).filter((row) => row.canPickSponsor || row.canShare);
}
