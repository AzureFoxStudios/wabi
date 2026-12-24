/**
 * Staff can set a new password for a member (the way back in for somebody who forgot theirs). The
 * server keeps a record: the member is told at every password sign-in until they choose a password
 * of their own, and the owner can read the list.
 */
import { fetchWithTimeout, getApiBase, safeJsonParse } from '$lib/api/utils';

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
