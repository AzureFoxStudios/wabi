import { get } from 'svelte/store';
import { getWabiDB } from './index';
import { getSocket } from '$lib/socketConnection';
import { connected } from '$lib/socket';
import { groupQueueDecision, NO_SERVER_QUEUE_ERROR, queueRejectionReason } from './queue/groupPolicy';
import { groupMembership } from '$lib/groupAccess';
import { _queuedRows, _tellIfNoRow, _trackMessageDelivery, _updateOptimisticMessage } from '$lib/messageStore';
import { mayGoAgain, messageDeliveries, serverKnowsRepeats, UNCONFIRMED_MESSAGE } from '$lib/messageDelivery';
import { channels } from '$lib/channelStore';
import { isLiveRetention } from '../../../../shared/messageRetention.js';
import { authSessionGeneration } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
import type { QueuedAction } from './types';
function markUnconfirmed(channelId: string, clientMessageId: string, error: string): void {
	_updateOptimisticMessage(channelId, message => message.clientMessageId === clientMessageId && Boolean(message.deliveryState) &&
		message.deliveryOutcome !== 'rejected',
		{ deliveryState: 'failed', deliveryError: error, deliveryOutcome: 'unknown' });
	_tellIfNoRow(channelId, clientMessageId, error === UNCONFIRMED_MESSAGE
		? 'A message you wrote earlier may not have arrived. Look in its conversation before you write it again.' : error);
}
const messageOf = (action: QueuedAction) => action.payload as { channelId?: string; clientMessageId?: string } | null;
const isMessage = (action: QueuedAction) => DRAIN_DISPATCH[action.type] === 'message';
/** In the order they were written. One that was sent at once came into the queue only when its answer didn't come. */
const writtenAt = (action: QueuedAction) => action.attemptedAt ?? action.createdAt;

const DRAIN_DISPATCH: Record<string, string> = {
	'send-message': 'message',
	'edit-message': 'edit-message',
	'delete-message': 'delete-message',
	'toggle-pin-message': 'toggle-pin-message',
	'add-reaction': 'add-emoji-reaction',
	'remove-reaction': 'remove-emoji-reaction',
	'pin-channel': 'pin-channel',
	'unpin-channel': 'unpin-channel',
	'update-profile': 'update-profile',
	'delete-dm': 'delete-dm',
	'message': 'message',
	'delete-emoji': 'delete-emoji',
	'delete-emoji-role-rule': 'delete-emoji-role-rule',
	'toggle-reception': 'toggle-reception',
};

let draining: Promise<void> | null = null;
let requested = false;
export function drainOutboundQueue(): Promise<void> {
	requested = true;
	if (!draining) draining = (async () => {
		try {
			do { requested = false; await drainOnce(); } while (requested);
		} finally {
			// Release in the same continuation as the last requested check.
			// Promise.finally creates a gap where a new request can be lost.
			draining = null;
		}
	})();
	return draining;
}

async function drainOnce(): Promise<void> {
	const db = getWabiDB();
	if (!db) return;

	const sock = getSocket();
	if (!sock || !get(connected)) return;
	const socketId = sock.id;
	const realm = groupMembership.realm();
	const server = getServerUrl();
	const generation = authSessionGeneration(server);
	const current = () => getSocket() === sock && sock.connected && sock.id === socketId && groupMembership.realm() === realm &&
		authSessionGeneration(server) === generation;

	const all = await db.listQueue();
	const pending = all.filter((action) => action.status === 'pending')
		.sort((a, b) => writtenAt(a) - writtenAt(b) || a.createdAt - b.createdAt);

	// Another tab has sent some of them, and only that one got the answer.
	const waiting = _queuedRows();
	if (waiting.length) for (const action of all) {
		const payload = messageOf(action);
		if (action.status === 'pending' || !isMessage(action) || action.authority?.realm !== realm || !payload?.channelId ||
			!waiting.some((row) => row.clientMessageId === payload.clientMessageId)) continue;
		_updateOptimisticMessage(payload.channelId, (row) => row.clientMessageId === payload.clientMessageId && row.deliveryState === 'queued',
			action.status === 'synced' ? { deliveryState: undefined }
				: { deliveryState: 'failed', deliveryError: action.error ?? UNCONFIRMED_MESSAGE, deliveryOutcome: action.deliveryOutcome });
	}

	/** It was sent once, and it can't go again. */
	const unconfirmed = async (payload: { channelId: string; clientMessageId: string }) => {
		// Use the same monotonic receipt transaction as the live deadline.
		await db.settleMessageReceipt(payload.channelId, payload.clientMessageId, realm,
			{ status: 'failed', error: UNCONFIRMED_MESSAGE, outcome: 'unknown' });
		if (current()) markUnconfirmed(payload.channelId, payload.clientMessageId, UNCONFIRMED_MESSAGE);
	};

	for (const action of pending) {
		if (!current()) return;
		const decision = groupQueueDecision(action, groupMembership);
		if (decision === 'defer') continue;
		if (decision === 'reject') {
			const payload = messageOf(action);
			// "Not sent" would be a guess: it went out once, before the group changed.
			if (isMessage(action) && action.attemptedAt !== undefined && action.authority?.realm === realm && payload?.channelId && payload.clientMessageId) {
				const key = { channelId: payload.channelId, clientMessageId: payload.clientMessageId };
				if (!messageDeliveries.has(sock, key)) await unconfirmed(key);
				continue;
			}
			const reason = queueRejectionReason(action);
			await db.markFailed(action.id, reason, false);
			if (current() && action.authority?.realm === realm && payload?.channelId && payload.clientMessageId) markUnconfirmed(payload.channelId, payload.clientMessageId, reason);
			continue;
		}
		// Without an account only the address says whose it is.
		if (!action.authority && !action.server) { await db.markFailed(action.id, NO_SERVER_QUEUE_ERROR, false); continue; }
		if (!action.authority && action.server !== server) continue;
		const eventName = DRAIN_DISPATCH[action.type];
		if (!eventName) continue;
		if (eventName === 'message') {
			const payload = messageOf(action);
			if (action.attemptedAt !== undefined && payload?.channelId && payload.clientMessageId && messageDeliveries.has(sock,
				{ channelId: payload.channelId, clientMessageId: payload.clientMessageId })) continue;
			if (!payload?.channelId || !payload.clientMessageId) {
				await db.markFailed(action.id, UNCONFIRMED_MESSAGE, false);
				continue;
			}
			// `init` starts the queue once more, and says what this server can do.
			const sentTo = serverKnowsRepeats(sock);
			if (sentTo === undefined) continue;
			const liveRoom = isLiveRetention(get(channels).find((channel) => channel.id === payload.channelId)?.autoDeleteAfter);
			const again = mayGoAgain(sock, action, liveRoom);
			if (action.attemptedAt !== undefined && !again) {
				// Another tab or a previous process may have submitted this intent.
				await unconfirmed({ channelId: payload.channelId, clientMessageId: payload.clientMessageId });
				continue;
			}
			if (!again && !await db.claimMessage(action.id, sentTo || undefined)) continue;
			// Claim before emit prevents cross-tab/reload duplicate delivery.
			// Recheck after the storage await: removal may have won the race.
			if (!current() || groupQueueDecision(action, groupMembership) !== 'send') {
				// One that goes again stays as it is, for the next connection to look at.
				if (!again) await db.markFailed(action.id, 'Not sent: connection or group access changed before sending.', false);
				continue;
			}
			_updateOptimisticMessage(payload.channelId, message => message.clientMessageId === payload.clientMessageId,
				{ deliveryState: 'sending', deliveryError: undefined });
			_trackMessageDelivery(sock, payload.channelId, payload.clientMessageId, () => {
				void db.settleMessageReceipt(payload.channelId!, payload.clientMessageId!, realm,
					{ status: 'failed', error: UNCONFIRMED_MESSAGE, outcome: 'unknown' }).catch(error => console.warn('[queue] Could not record unconfirmed delivery', error));
			// It stays in the queue as it is, for the next connection.
			}, async () => {});
		}
		try {
			sock.emit(eventName, action.payload);
			// Chat stays pending until message-accepted. Socket.IO emit is not
			// a server acknowledgement. The attempt marker prevents unsafe retry.
			if (eventName !== 'message') await db.markSynced(action.id);
			// The room may not be joined yet, and then nobody tells this connection that the edit arrived.
			if (action.type === 'edit-message') {
				const { channelId, messageId } = action.payload as { channelId: string; messageId: string };
				_updateOptimisticMessage(channelId, message => message.id === messageId && message.deliveryState === 'queued', { deliveryState: undefined });
			}
		} catch {
			const payload = action.payload as { channelId?: string; clientMessageId?: string } | null;
			if (eventName === 'message' && payload?.channelId && payload.clientMessageId) messageDeliveries.unconfirm(sock,
				{ channelId: payload.channelId, clientMessageId: payload.clientMessageId });
			break;
		}
	}

	// Call owners readmit after authoritative init. Queue dispatch is neither
	// roster acknowledgement nor ownership of a media transport.
}
