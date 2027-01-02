import { get } from 'svelte/store';
import { getWabiDB, sentFromElsewhere } from './index';
import { getSocket } from '$lib/socketConnection';
import { connected } from '$lib/socket';
import { groupQueueDecision, isKeptDelete, NO_SERVER_QUEUE_ERROR, queueRejectionCode, queueRejectionReason } from './queue/groupPolicy';
import { groupMembership } from '$lib/groupAccess';
import { _askedToDelete, _askToDelete, _notDeleted, _trackMessageDelivery, _updateOptimisticMessage } from '$lib/messageStore';
import { messageDeliveries, serverKnowsRepeats, UNCONFIRMED_MESSAGE } from '$lib/messageDelivery';
import { _filesStay, _goesAgain, _noteRepeat, _putRightIn, _roomKeeps, _sealFirst } from '$lib/unsentMessages';
import { _deleteChat } from '$lib/dm/deletedLater';
import { sendRefusalText } from '$lib/limitRefusal';
import { askAbout, wayOf } from '$lib/openWords';
import { authSessionGeneration } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
import { bookmarkChannel } from '$lib/serverSettings';
import type { DeletePayload, MessagePayload, QueuedAction } from './types';

/** An edit is not among them: it goes out when its room is here again, because the message may have been changed since (messageEdits.ts). */
const DRAIN_DISPATCH: Record<string, string> = {
	'send-message': 'message',
	'delete-message': 'delete-message',
	'toggle-pin-message': 'toggle-pin-message',
	'add-reaction': 'add-emoji-reaction',
	'remove-reaction': 'remove-emoji-reaction',
	// Left by an older version: bookmarks stay on the device now.
	'pin-channel': 'pin-channel',
	'unpin-channel': 'unpin-channel',
	'update-profile': 'update-profile',
	'delete-dm': 'delete-dm',
	'message': 'message',
	'delete-emoji': 'delete-emoji',
	'delete-emoji-role-rule': 'delete-emoji-role-rule',
	'toggle-reception': 'toggle-reception',
};

/** An earlier Wabi put a message here only when its answer did not come. */
const writtenAt = (action: QueuedAction): number => Math.min(action.createdAt, action.attemptedAt ?? action.createdAt);

/** For so long, what comes after a message in its room waits for the tab that has just sent that one. Mostly its news come at once; but it can be closed. */
const OTHER_TAB_MS = 15_000;
let ownTurn: ReturnType<typeof setTimeout> | undefined;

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

	const pending = (await db.listQueue({ status: 'pending' })).sort((a, b) => writtenAt(a) - writtenAt(b));
	/** Rooms where a message stays here for the moment. What was written there after it stays behind it. */
	const held = new Set<string>();
	/** Rooms with a message that the server has not confirmed yet. */
	const open = new Set<string>();
	/** One tab sends what waits in a room, one after the other: over two connections the server could get them in another order. */
	const otherTabIsAtIt = (channelId: string): void => {
		held.add(channelId);
		clearTimeout(ownTurn);
		ownTurn = setTimeout(() => void drainOutboundQueue(), OTHER_TAB_MS);
	};
	/** Open words wait until the server has said how the conversation stands now (openWords.ts). That starts the queue once more. */
	const mustAsk = ({ channelId, text }: MessagePayload): boolean => {
		if (wayOf(channelId, text) !== 'ask') return false;
		held.add(channelId);
		void askAbout(channelId);
		return true;
	};

	const noFilesThere = ({ id }: QueuedAction) => db.markFailed(id, sendRefusalText({ code: 'live_no_files' }) ?? UNCONFIRMED_MESSAGE, false, 'live_no_files');

	for (const action of pending) {
		if (!current()) return;
		const room = (action.payload as Partial<MessagePayload> | null)?.channelId;
		try {
			const eventName = DRAIN_DISPATCH[action.type];
			// It may have reached the server already, from here, from another tab or before the page was loaded
			// again. A server that posts it only once gets it again. For any other, unsentMessages.ts finds out what became of it.
			const again = eventName === 'message' && action.attemptedAt !== undefined;
			if (eventName === 'message' && action.authority?.realm === realm) open.add(room!);
			if (again && db.isElsewhere(action)) {
				if (action.authority?.realm === realm && db.isElsewhere(action, OTHER_TAB_MS)) otherTabIsAtIt(room!);
				continue;
			}
			if (again && !_goesAgain(action)) continue;
			const decision = groupQueueDecision(action, groupMembership);
			if (decision === 'defer') continue;
			if (decision === 'reject') {
				if (isKeptDelete(action)) {
					// Its writer is not in the group any more. No server says that the message is still there, so this does.
					const { messageId } = action.payload as DeletePayload;
					if (await db.settleDelete(messageId)) _notDeleted(messageId, { code: 'left_group' });
				} else await db.markFailed(action.id, queueRejectionReason(action), false, queueRejectionCode(action, groupMembership));
				continue;
			}
			// Without an account only the address says whose it is.
			if (!action.authority && !action.server) { await db.markFailed(action.id, NO_SERVER_QUEUE_ERROR, false); continue; }
			if (!action.authority && action.server !== server) continue;
			if (!eventName) continue;
			if (eventName === 'message') {
				const payload = action.payload as MessagePayload;
				const { channelId, clientMessageId } = payload ?? {};
				if (sentFromElsewhere.has(clientMessageId)) continue;
				if (!channelId || !clientMessageId) {
					await db.markFailed(action.id, UNCONFIRMED_MESSAGE, false);
					continue;
				}
				// `init` says what this server can do, and starts the queue once more.
				const sentTo = serverKnowsRepeats(sock);
				if (sentTo === undefined || held.has(channelId) || _putRightIn(channelId) || mustAsk(payload)) continue;
				if (_filesStay(payload)) { await noFilesThere(action); continue; }
				// Claimed before it is sent, so that no other tab and no reload can send it too. The claim
				// takes a moment, and in it the line, the group or the session can be gone. Nothing has left yet.
				if (again) {
					if (!await db.claimRepeat(action.id, action.again)) { otherTabIsAtIt(channelId); continue; }
					if (!current() || !_goesAgain(action) || mustAsk(payload)) continue;
				} else {
					if (!await db.claimMessage(action.id, sentTo || undefined, _roomKeeps(channelId))) { otherTabIsAtIt(channelId); continue; }
					const still = groupQueueDecision(action, groupMembership);
					if (authSessionGeneration(server) !== generation) {
						await db.markFailed(action.id, 'Not sent: signed out before it was sent.', false, 'signed_out');
						return;
					}
					if (still === 'reject') {
						await db.markFailed(action.id, queueRejectionReason(action), false, queueRejectionCode(action, groupMembership));
						continue;
					}
					if (still === 'defer' || !current() || mustAsk(payload)) {
						await db.releaseMessage(action.id);
						continue;
					}
					if (_filesStay(payload)) { await noFilesThere(action); continue; }
				}
				_updateOptimisticMessage(channelId, message => message.clientMessageId === clientMessageId,
					{ deliveryState: 'sending', deliveryError: undefined, deliveryOutcome: undefined });
				if (again) _noteRepeat(sock, clientMessageId);
				// The server would refuse them, but it would have seen them.
				else if (wayOf(channelId, payload.text) === 'seal') { _sealFirst(payload); continue; }
				_trackMessageDelivery(sock, channelId, clientMessageId);
				// It stays in the queue until message-accepted: that socket.io took it is no answer from the server.
				try { sock.emit(eventName, payload); }
				catch { messageDeliveries.unconfirm(sock, { channelId, clientMessageId }); return; }
				continue;
			}
			// A vote in a poll that has ended meanwhile, given or taken back. After the end none counts, and none goes out.
			const { until } = (action.payload ?? {}) as { until?: string };
			if (until && Date.parse(until) <= Date.now()) { await db.markSynced(action.id); continue; }
			if (isKeptDelete(action)) {
				// It stays until the server has answered: the line can go while it is on its way.
				const payload = action.payload as DeletePayload;
				if (!_askedToDelete(sock, payload.messageId)) _askToDelete(sock, payload);
				continue;
			}
			if (eventName === 'delete-dm') {
				// What was written there before goes first. What was written since waits until the chat is gone, or it would go with it.
				if (!open.has(room!) && serverKnowsRepeats(sock) !== undefined && !db.isElsewhere(action)) await _deleteChat(sock, action, current);
				held.add(room!);
				continue;
			}
			if (eventName === 'pin-channel' || eventName === 'unpin-channel') bookmarkChannel((action.payload as { channelId: string }).channelId, eventName === 'pin-channel', server);
			else sock.emit(eventName, action.payload);
			await db.markSynced(action.id);
		} catch (error) {
			// This device could not read or write what it holds. That keeps back what was written in the same room, and nothing else.
			console.warn('[queue] Something that waits could not leave', error);
			if (room) held.add(room);
		}
	}

	// Call owners readmit after authoritative init. Queue dispatch is neither
	// roster acknowledgement nor ownership of a media transport.
}
