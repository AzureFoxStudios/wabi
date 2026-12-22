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

export async function createInviteLink(
	server: string,
	token: string,
	request: typeof fetch = fetch
): Promise<{ link: string; expiresAt: number }> {
	const response = await request(`${server.replace(/\/+$/, '')}/api/invites`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
		credentials: 'include',
		body: JSON.stringify({ expiresInHours: INVITE_HOURS }),
		signal: AbortSignal.timeout(8000)
	});
	const data = await response.json().catch(() => null);
	if (!response.ok) throw new Error(data?.error || `Invite link refused (${response.status})`);
	return { link: makeInvitation(server, data.token), expiresAt: Number(data.expiresAt) * 1000 };
}
