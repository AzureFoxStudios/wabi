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

/** `unanswered`: no word from the server, so it may be deleted all the same. Otherwise `error` is what the server said. */
export type DeleteDmResult = { ok: true; queued?: boolean } | { ok: false; error: string; unanswered?: boolean };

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
		const timeout = setTimeout(() => finish({ ok: false, error: 'Timed out deleting DM', unanswered: true }), timeoutMs);
		sock.on('dm-deleted', handleDeleted);
		sock.on('dm-error', handleError);
		sock.emit('delete-dm', { channelId });
	});
}

export function normalizeCreateDmTargetId(userId: string): string {
	const trimmed = String(userId || '').trim();
	if (!trimmed) return '';
	return /^\d+$/.test(trimmed) ? `user-${trimmed}` : trimmed;
}

function dmCreatePayloadMatchesTarget(payload: { channel?: Channel; channelId?: string; otherUser?: User } | undefined, targetUserId: string): boolean {
	if (!payload || !targetUserId) return false;
	const normalizedTarget = normalizeCreateDmTargetId(targetUserId);
	const channel = payload.channel;
	if (payload.otherUser?.id && normalizeCreateDmTargetId(payload.otherUser.id) === normalizedTarget) return true;
	if (payload.otherUser?.dbUserId && normalizeCreateDmTargetId(`user-${payload.otherUser.dbUserId}`) === normalizedTarget) return true;
	if (channel?.otherUser?.id && normalizeCreateDmTargetId(channel.otherUser.id) === normalizedTarget) return true;
	if (channel?.otherUser?.dbUserId && normalizeCreateDmTargetId(`user-${channel.otherUser.dbUserId}`) === normalizedTarget) return true;
	if (channel?.members?.some((memberId) => normalizeCreateDmTargetId(memberId) === normalizedTarget)) return true;
	return Boolean(payload.channelId && dmChannelIdIncludesTarget(payload.channelId, normalizedTarget));
}

/** True when `channelId` is a `dm-user-{a}-user-{b}` id with the target as a or b. */
function dmChannelIdIncludesTarget(channelId: string, targetUserId: string): boolean {
	const pair = /^dm-user-(\d+)-user-(\d+)$/.exec(channelId);
	const target = /^user-(\d+)$/.exec(normalizeCreateDmTargetId(targetUserId));
	if (!pair || !target) return false;
	const targetId = Number(target[1]);
	return Number(pair[1]) === targetId || Number(pair[2]) === targetId;
}

/**
 * Emit `create-dm` and settle on the server's answer for this pair only:
 * a matching `dm-created` is success; a `dm-error` with no channelId or with
 * this pair's DM id is the refusal. Errors about other channels are ignored.
 */
export function awaitDmCreation(
	sock: DmDeletionSocket,
	targetUserId: string,
	timeoutMs = 8000
): Promise<CreateDmLikeResult> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (result: CreateDmLikeResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			sock.off('dm-created', handleCreated);
			sock.off('dm-error', handleError);
			resolve(result);
		};
		const handleCreated = (payload: { channel?: Channel; channelId?: string; otherUser?: User }) => {
			if (!dmCreatePayloadMatchesTarget(payload, targetUserId)) return;
			const channelId = payload.channel?.id || payload.channelId;
			if (!channelId) return;
			finish({ ok: true, channelId, channel: payload.channel });
		};
		const handleError = (payload: { error?: string; channelId?: string }) => {
			// Duplicate-DM errors are useful: the server gives us the existing id.
			// Other create failures do not include a target, so resolve them for the
			// active request rather than leaving the picker spinning forever. An
			// error naming some other channel (a failed delete elsewhere) is not
			// the answer to this request.
			if (payload?.channelId && !dmChannelIdIncludesTarget(payload.channelId, targetUserId)) return;
			finish({
				ok: false,
				error: payload?.error || 'Failed to create DM',
				channelId: payload?.channelId
			});
		};
		const timeout = setTimeout(() => finish({ ok: false, error: 'Timed out starting DM' }), timeoutMs);
		sock.on('dm-created', handleCreated);
		sock.on('dm-error', handleError);
		sock.emit('create-dm', { targetUserId });
	});
}
