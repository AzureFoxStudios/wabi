import { makeInvitation } from './hostInvites';

/** One link lets one person make one account. The server accepts 1 to 168 hours. */
export const INVITE_HOURS = 24;

/** The server lets only the owner create, list or withdraw invite links. */
export function canCreateInvites(role: string | null | undefined): boolean {
	return (role ?? '').toLowerCase() === 'owner';
}

/** False when the address only works on this computer, or is plain http on the internet: a link to it would not work. */
export function canShareServerAddress(server: string): boolean {
	try {
		makeInvitation(server, '0'.repeat(64));
		return true;
	} catch {
		return false;
	}
}

async function invites(server: string, token: string, method: string, path = '', body?: unknown, request: typeof fetch = fetch) {
	const response = await request(`${server.replace(/\/+$/, '')}/api/invites${path}`, {
		method,
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
		credentials: 'include',
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
		signal: AbortSignal.timeout(8000)
	});
	const data = await response.json().catch(() => null);
	if (!response.ok) throw new Error(data?.error || `Invite link refused (${response.status})`);
	return data;
}

export async function createInviteLink(
	server: string,
	token: string,
	request: typeof fetch = fetch,
	hours = INVITE_HOURS
): Promise<{ link: string; expiresAt: number }> {
	const data = await invites(server, token, 'POST', '', { expiresInHours: hours }, request);
	return { link: makeInvitation(server, data.token), expiresAt: Number(data.expiresAt) * 1000 };
}

/**
 * The server may have made a link whose answer got lost, and nobody will ever see it. So before the next one is
 * made, it is taken back: one person's, unused, and made about when this page asked for it. If even that
 * doesn't work it stays, lets in one person and ends by itself.
 */
export async function withdrawUnanswered(server: string, token: string, askedAt: number, hours: number, request: typeof fetch = fetch): Promise<void> {
	try {
		const data = await invites(server, token, 'GET', '', undefined, request), ends = askedAt + hours * 3600_000;
		for (const one of (data?.invites ?? []) as Array<Record<string, unknown>>) {
			const late = Number(one.expiresAt) * 1000 - ends;
			if (!one.roleId && one.uses === 1 && !one.consumed && !one.revoked && late > -60_000 && late < 120_000) await withdrawInvite(server, token, String(one.id), request);
		}
	} catch { /* then it ends by itself */ }
}

/** The most people one link lets in, and the most days it can last, as the server has it. */
export const GROUP_LINK_LIMITS = { people: 500, days: 7 } as const;

/** One link for a whole group: everybody who joins with it gets this listed role. */
export interface GroupLink { id: string; roleId: string; uses: number; used: number; expiresAt: number }

export async function createGroupLink(
	server: string, token: string, group: { roleId: string; people: number; days: number }, request: typeof fetch = fetch
): Promise<{ id: string; link: string; expiresAt: number }> {
	const data = await invites(server, token, 'POST', '', { expiresInHours: group.days * 24, uses: group.people, roleId: group.roleId }, request);
	// An older server knows no groups and refuses the fields, so this is always a link for the group.
	return { id: data.id, link: makeInvitation(server, data.token), expiresAt: Number(data.expiresAt) * 1000 };
}

/** The links for groups that still let somebody in. The links themselves are told only once, when made. */
export async function listGroupLinks(server: string, token: string, request: typeof fetch = fetch): Promise<GroupLink[]> {
	const data = await invites(server, token, 'GET', '', undefined, request);
	return ((data?.invites ?? []) as Array<Record<string, unknown>>)
		.filter((one) => typeof one.roleId === 'string' && !one.consumed && !one.revoked && Number(one.expiresAt) * 1000 > Date.now())
		.map((one) => ({ id: String(one.id), roleId: String(one.roleId), uses: Number(one.uses), used: Number(one.used), expiresAt: Number(one.expiresAt) * 1000 }));
}

export async function withdrawInvite(server: string, token: string, id: string, request: typeof fetch = fetch): Promise<void> {
	await invites(server, token, 'DELETE', `/${encodeURIComponent(id)}`, undefined, request);
}
