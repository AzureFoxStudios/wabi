/**
 * Staff can set a new password for a member (the way back in for somebody who forgot theirs). The
 * server keeps a record: the member is told at every password sign-in until they choose a password
 * of their own, and the owner can read the list.
 */
import { fetchWithTimeout, getApiBase, safeJsonParse } from '$lib/api/utils';
import { normalizeServerUrl } from '$lib/serverUrl';

export type StaffPasswordReset = {
	id: string;
	targetUserId: number;
	/** null: the account no longer exists. */
	targetUsername: string | null;
	actorUserId: number;
	actorUsername: string | null;
	atMs: number;
	/** The member has not chosen a password of their own since. */
	noticeOpen: boolean;
};

/** When staff reset this account's password, from the answer to a sign-in; undefined when they did not. */
export function staffPasswordResetAt(answer: unknown): number | undefined {
	const at = (answer as { staffPasswordReset?: { at?: unknown } | null } | null)?.staffPasswordReset?.at;
	return typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : undefined;
}

const HANDED_OVER = 'wabi.staffReset.signedIn';

/** Somebody signed in on the page of an invitation. The app that opens next tells them, as its own sign-in page does. */
export function handOverStaffReset(server: string, answer: unknown): void {
	const at = staffPasswordResetAt(answer);
	const user = (answer as { user?: { id?: unknown } } | null)?.user?.id;
	try {
		if (at) sessionStorage.setItem(HANDED_OVER, JSON.stringify({ server: normalizeServerUrl(server), user, at }));
		else sessionStorage.removeItem(HANDED_OVER);
	} catch { /* then the next sign-in with the password says it */ }
}

/** Once, and only for the account it is about. */
export function takeStaffReset(server: string | null, user: number | null): number | null {
	try {
		const kept = JSON.parse(sessionStorage.getItem(HANDED_OVER) ?? 'null') as { server?: unknown; user?: unknown; at?: unknown } | null;
		sessionStorage.removeItem(HANDED_OVER);
		return server && user !== null && kept?.server === normalizeServerUrl(server) && kept.user === user ? staffPasswordResetAt({ staffPasswordReset: kept }) ?? null : null;
	} catch {
		return null;
	}
}

/** The record, newest first. The server answers only the owner; a refusal throws. */
export async function listStaffPasswordResets(token: string): Promise<StaffPasswordReset[]> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/admin/users/password-resets`, {
		method: 'GET',
		headers: { Authorization: `Bearer ${token}` },
		credentials: 'include'
	});
	const data = (await safeJsonParse(res)) as { resets?: StaffPasswordReset[]; error?: string } | null;
	if (!res.ok || !Array.isArray(data?.resets)) {
		throw Object.assign(new Error(data?.error || 'The record of password resets could not be loaded'), { status: res.status });
	}
	return data.resets;
}
