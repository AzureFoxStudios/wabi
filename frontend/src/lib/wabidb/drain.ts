import { get } from 'svelte/store';
import { getWabiDB } from './index';
import { getSocket } from '$lib/socketConnection';
import { connected } from '$lib/socket';
import { groupQueueDecision, queueRejectionReason } from './queue/groupPolicy';
import { groupMembership } from '$lib/groupAccess';
import { _updateOptimisticMessage, _trackMessageDelivery } from '$lib/messageStore';
import { mayGoAgain, messageDeliveries, serverKnowsRepeats, UNCONFIRMED_MESSAGE } from '$lib/messageDelivery';
import { channels } from '$lib/channelStore';
import { isLiveRetention } from '../../../../shared/messageRetention.js';
import { authSessionGeneration } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
function markUnconfirmed(channelId: string, clientMessageId: string, error: string): void {
	_updateOptimisticMessage(channelId, message => message.clientMessageId === clientMessageId && Boolean(message.deliveryState) &&
		message.deliveryOutcome !== 'rejected',
		{ deliveryState: 'failed', deliveryError: error, deliveryOutcome: 'unknown' });
}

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

	const pending = (await db.listQueue({ status: 'pending' })).sort(
		(a, b) => a.createdAt - b.createdAt
	);

	for (const action of pending) {
		if (!current()) return;
		const decision = groupQueueDecision(action, groupMembership);
		if (decision === 'defer') continue;
		if (decision === 'reject') {
			const reason = queueRejectionReason(action);
			await db.markFailed(action.id, reason, false);
			const payload = action.payload as { channelId?: string; clientMessageId?: string } | null;
			if (current() && action.authority?.realm === realm && payload?.channelId && payload.clientMessageId) markUnconfirmed(payload.channelId, payload.clientMessageId, reason);
			continue;
		}
		const eventName = DRAIN_DISPATCH[action.type];
		if (!eventName) continue;
		if (eventName === 'message') {
			const payload = action.payload as { channelId?: string; clientMessageId?: string } | null;
			if (action.attemptedAt !== undefined && payload?.channelId && payload.clientMessageId && messageDeliveries.has(sock,
				{ channelId: payload.channelId, clientMessageId: payload.clientMessageId })) continue;
			if (!payload?.channelId || !payload.clientMessageId) {
				await db.markFailed(action.id, UNCONFIRMED_MESSAGE, false);
				continue;
			}
			// `init` starts the queue once more, and says what this server can do.
			if (action.attemptedAt !== undefined && serverKnowsRepeats(sock) === undefined) continue;
			const liveRoom = isLiveRetention(get(channels).find((channel) => channel.id === payload.channelId)?.autoDeleteAfter);
			const again = action.attemptedAt !== undefined && mayGoAgain(sock, action.attemptedAt, liveRoom);
			if (action.attemptedAt !== undefined && !again) {
				// Another tab or a previous process may have submitted this intent.
				// Use the same monotonic receipt transaction as the live deadline.
				await db.settleMessageReceipt(payload.channelId, payload.clientMessageId, realm,
					{ status: 'failed', error: UNCONFIRMED_MESSAGE, outcome: 'unknown' });
				if (current()) markUnconfirmed(payload.channelId, payload.clientMessageId, UNCONFIRMED_MESSAGE);
				continue;
			}
			if (!again && !await db.claimMessage(action.id)) continue;
			// Claim before emit prevents cross-tab/reload duplicate delivery.
			// Recheck after the storage await: removal may have won the race.
			if (!current() || groupQueueDecision(action, groupMembership) !== 'send') {
				await db.markFailed(action.id, 'Not sent: connection or group access changed before sending.', false);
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
