import type { Channel, User } from './socket-types';
import { findExistingDmChannel } from './dmConversations';
import { getDmDirectoryKey } from './dmUserDirectory';

export type CreateDmLikeResult =
	| { ok: true; channelId: string; channel?: Channel }
	| { ok: false; error: string; channelId?: string };

export type ResolveDmEntryResult =
	| { ok: true; channelId: string; existing: boolean }
	| { ok: false; error: string };

export async function resolveDmEntry(options: {
	channels: Channel[];
	target: User;
	createDm: (targetId: string) => Promise<CreateDmLikeResult>;
}): Promise<ResolveDmEntryResult> {
	const existing = findExistingDmChannel(options.channels, options.target);
	if (existing) {
		return { ok: true, channelId: existing.id, existing: true };
	}

	const result = await options.createDm(getDmDirectoryKey(options.target));
	if (result.ok === false) {
		return { ok: false, error: result.error };
	}

	return { ok: true, channelId: result.channelId, existing: false };
}

export type DeleteDmResult = { ok: true; queued?: boolean } | { ok: false; error: string };

type DmDeletionSocket = {
	on(event: string, handler: (payload: any) => void): unknown;
	off(event: string, handler: (payload: any) => void): unknown;
	emit(event: string, payload: unknown): unknown;
};

/**
 * Emit `delete-dm` and settle on the server's answer for this DM only:
 * `dm-deleted` is success, a `dm-error` carrying this channelId is the
 * refusal (for example a timed-out participant). Answers about other DMs are
 * ignored, so a refusal is never mistaken for a delete.
 */
export function awaitDmDeletion(
	sock: DmDeletionSocket,
	channelId: string,
	timeoutMs = 8000
): Promise<DeleteDmResult> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (result: DeleteDmResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			sock.off('dm-deleted', handleDeleted);
			sock.off('dm-error', handleError);
			resolve(result);
		};
		const handleDeleted = (payload: { channelId?: string }) => {
			if (payload?.channelId !== channelId) return;
			finish({ ok: true });
		};
		const handleError = (payload: { channelId?: string; error?: string }) => {
			if (payload?.channelId !== channelId) return;
			finish({ ok: false, error: payload?.error || 'Failed to delete DM' });
		};
		const timeout = setTimeout(() => finish({ ok: false, error: 'Timed out deleting DM' }), timeoutMs);
		sock.on('dm-deleted', handleDeleted);
		sock.on('dm-error', handleError);
		sock.emit('delete-dm', { channelId });
	});
}
