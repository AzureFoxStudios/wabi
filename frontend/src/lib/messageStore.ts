/**
 * messageStore.ts
 * Core message state and operations
 */

import { filesOf, forgetMediaCopies } from './fileLinks/mediaCopies';
import { plainUploadText, plainUploadUrl } from './fileLinks/uploadLinks';
import { writable, readable, get, type Readable } from 'svelte/store';
import type { Message } from './socket-types';
import type { MessageType } from '../../../packages/wabi-protocol/src/generated/MessageType';
import { getSocket, connected } from './socketConnection';
import { getWabiDB } from '$lib/wabidb';
import { currentUser } from './presenceStore';
import { groupMembership } from './groupAccess';
import { authSessionGeneration, getGuestSessionId, onAuthSessionCleared } from './authSession';
import { getServerUrl, normalizeServerUrl } from './serverUrl';
import { isOwnMessage, messageDeliveries, PATIENT_RECEIPT_MS, serverKnowsRepeats, UNCONFIRMED_MESSAGE } from './messageDelivery';
import { MESSAGE_QUEUE_OWNERSHIP_ERROR } from './wabidb/queue/groupPolicy';
import { E2EE_MESSAGE_PREFIX, encryptMessageForChannel, prepareIncomingE2eeMessage } from './e2ee';
import { E2EE_OBSERVED, E2EE_READ, isE2eeObserved, isE2eeRead, keepE2eeRead, rememberE2eeRead, sealedBesideWords } from './e2eeEnvelope';
import { shouldAttemptE2eeForChannelType } from './e2eeChannelPolicy';
import { isLiveRetention } from '../../../shared/messageRetention.js';
import { findRow, inRuns, roomOf, rowsAt, runsOf } from './historyRuns';
import { showToast } from './toast';
import { _ } from './i18n';
import { encryptionFailureText } from './e2eeSendFailure';

export const channelMessages = writable<Record<string, Message[]>>({ general: [] });
export const unreadCount = writable(0);
export const lastReadMessageId = writable<string | null>(null);
/** Per channel, the first message that arrived while it was not being looked at: where the
 * "new" divider goes. It stays put as more arrive, and is forgotten once the channel is left. */
export const channelFirstUnread = writable<Record<string, string>>({});
export const channelUnreadCounts = writable<Record<string, number>>({});

const e2eeHydrating = new Set<string>();
// Only encrypted messages need a hydration cache. Keeping every plaintext
// message's text here duplicated the entire loaded chat history in memory.
const e2eeSeenText = new Map<string, string>();

/**
 * One receive boundary for live messages, history, reconnects and edits. The
 * socket layer is allowed to carry opaque ciphertext, but render/search/context
 * code downstream sees only authenticated plaintext or a safe failure marker.
 */
channelMessages.subscribe((state) => {
	let liveCiphertextKeys: Set<string> | null = e2eeSeenText.size ? new Set() : null;
	for (const [held, messages] of Object.entries(state)) {
		// Two views of a room hold the same message: it is opened once, for both.
		const channelId = roomOf(held);
		for (const message of messages) {
			const ciphertext = typeof message?.text === 'string' ? message.text : '';
			if (!ciphertext.startsWith(E2EE_MESSAGE_PREFIX)) continue;
			const scanKey = `${channelId}|${message.id || message.clientMessageId || ''}`;
			(liveCiphertextKeys ??= new Set()).add(scanKey);
			if (e2eeSeenText.get(scanKey) === ciphertext) continue;
			const key = `${channelId}|${message.id}|${message.clientMessageId || ''}|${ciphertext}`;
			if (e2eeHydrating.has(key)) continue;
			e2eeHydrating.add(key);
			e2eeSeenText.set(scanKey, ciphertext);
			void prepareIncomingE2eeMessage(channelId, message)
				.then((prepared) => {
					channelMessages.update((current) => inRuns(current, runsOf(channelId), (list) => {
						let changed = false;
						const next = list.map((candidate) => {
							const sameIdentity = candidate.id === message.id ||
								(Boolean(candidate.clientMessageId) && candidate.clientMessageId === message.clientMessageId);
							if (!sameIdentity || candidate.text !== ciphertext) return candidate;
							changed = true;
							// What happened to the row while it was being opened, a reaction or a pin, stays.
							return isE2eeRead(prepared) ? keepE2eeRead(prepared, candidate) : { ...prepared, reactions: candidate.reactions, isPinned: candidate.isPinned };
						});
						return changed ? next : list;
					}));
				})
				.catch((error) => console.warn('[e2ee] Message hydration failed', error))
				.finally(() => e2eeHydrating.delete(key));
		}
	}
	if (liveCiphertextKeys) {
		for (const key of e2eeSeenText.keys()) {
			if (!liveCiphertextKeys.has(key)) e2eeSeenText.delete(key);
		}
	}
});

/**
 * A page of messages with its envelopes opened, so that it is drawn once, in its final height. One
 * that takes longer than this stays closed and is opened after it was drawn, like any other.
 */
const PAGE_OPENS_WITHIN_MS = 1500;
export async function openEnvelopes(channelId: string, messages: Message[], within = PAGE_OPENS_WITHIN_MS): Promise<Message[]> {
	const opened = [...messages];
	const all = Promise.all(messages.map(async (message, at) => {
		opened[at] = await prepareIncomingE2eeMessage(channelId, message).catch(() => message);
	}));
	await Promise.race([all, new Promise((resolve) => setTimeout(resolve, within))]);
	return [...opened];
}

/** `key` is a room (its latest end) or one view of it (historyRuns.ts). */
export function channelMessagesStore(key: string): Readable<Message[]> {
	if (!key) return readable([]);
	// The slice only needs the global subscription while a view displays it.
	// In particular, switching channels must not retain a subscription and
	// message array for every channel visited during a long session.
	const initial = rowsAt(get(channelMessages), key) || [];
	return readable<Message[]>(initial, (set) => {
		let prev = initial;
		return channelMessages.subscribe((map) => {
			const rows = rowsAt(map, key);
			const next = rows || [];
			if (next !== prev && !(rows === undefined && prev.length === 0)) {
				prev = next;
				set(next);
			}
		});
	});
}

// Kept for callers that previously invalidated the cache. Slices are now
// ephemeral, so there is no retained entry to drop.
export function dropChannelMessagesStore(_channelId: string): void {}

function createClientMessageId(channelId: string): string {
	return `optimistic:${channelId}:${Date.now()}:${Math.random().toString(36).substring(7)}`;
}

function computeOptimisticDeletionTime(channelId: string, timestamp: number): number | undefined {
	const OPTIMISTIC_DELETE_WINDOW_MS = 10 * 60 * 1000;
	const age = Date.now() - timestamp;
	return age < OPTIMISTIC_DELETE_WINDOW_MS ? Date.now() + (OPTIMISTIC_DELETE_WINDOW_MS - age) : undefined;
}

/** Under which runs a message written here is put. messagePagination.ts leaves out a view that reads far back. */
let runsForOwn: (channelId: string) => string[] = runsOf;
export function placeOwnMessages(choose: (channelId: string) => string[]): void {
	runsForOwn = choose;
}

/** Add a row that only this device has. */
export function addOwnRow(channelId: string, message: Message): void {
	const keys = runsForOwn(channelId);
	channelMessages.update((msgs) => inRuns(msgs, keys, (rows) => [...rows, message]));
}
function removeOptimisticMessage(channelId: string, messageId: string): void {
	channelMessages.update((msgs) => inRuns(msgs, runsOf(channelId), (rows) =>
		rows.some((m) => m.id === messageId) ? rows.filter((m) => m.id !== messageId) : rows));
}
function updateOptimisticMessage(channelId: string, matcher: (message: Message) => boolean, patch: Partial<Message>): void {
	channelMessages.update((msgs) => inRuns(msgs, runsOf(channelId), (existing) => {
		let changed = false;
		const nextMessages = existing.map((message) => {
			if (!matcher(message)) return message;
			changed = true;
			// The echo of an edit made here brings the envelope this device sealed: its words are known.
			return keepE2eeRead(message, { ...message, ...patch });
		});
		return changed ? nextMessages : existing;
	}));
}

/**
 * Known shared channel types can safely bypass the private-room E2EE endpoint.
 * If the channel has not hydrated yet, keep the old fail-closed behavior and
 * attempt E2EE rather than assuming plaintext is allowed.
 */
async function shouldAttemptE2eeForChannel(channelId: string): Promise<boolean> {
	try {
		const { channels } = await import('./channelStore');
		const channel = get(channels).find((candidate) => candidate.id === channelId);
		return shouldAttemptE2eeForChannelType(channel?.type);
	} catch {
		return true;
	}
}

/** "Nothing is saved" holds for this device too: what is said in a room set to Live never waits in its queue. */
async function neverWaits(channelId: string): Promise<boolean> {
	const { channels } = await import('./channelStore');
	return isLiveRetention(get(channels).find((candidate) => candidate.id === channelId)?.autoDeleteAfter);
}

export function markMessagesAsRead(): void {
	const sock = getSocket();
	if (sock) sock.emit('mark-messages-as-read');
}

/**
 * The channel has been seen: its count goes to zero here whether or not the server can be told
 * right now. The "new" divider is left for `forgetFirstUnread`, so it stays while the reader is
 * still looking at the messages it marks.
 */
export function markChannelAsRead(channelId: string, options: { keepDivider?: boolean } = {}): void {
	const prior = get(channelUnreadCounts)[channelId] || 0;
	if (prior > 0) {
		channelUnreadCounts.update((counts) => ({ ...counts, [channelId]: 0 }));
		unreadCount.update((count) => Math.max(0, count - prior));
	}
	if (!options.keepDivider) forgetFirstUnread(channelId);
	getSocket()?.emit('mark-channel-as-read', { channelId });
}

/** A room that is gone for this person counts no more, and a chat that gets its id later begins without its "new" divider. Without a room: all of them. */
export function _forgetUnread(channelId?: string): void {
	if (channelId === undefined) {
		channelUnreadCounts.set({});
		channelFirstUnread.set({});
		unreadCount.set(0);
		return;
	}
	forgetFirstUnread(channelId);
	const { [channelId]: gone, ...rest } = get(channelUnreadCounts);
	if (gone === undefined) return;
	channelUnreadCounts.set(rest);
	unreadCount.update((count) => Math.max(0, count - gone));
}

/** Drop a channel's "new" divider, once the reader has moved on from it. */
export function forgetFirstUnread(channelId: string): void {
	if (!(channelId in get(channelFirstUnread))) return;
	channelFirstUnread.update((marks) => {
		const { [channelId]: _gone, ...rest } = marks;
		return rest;
	});
}

export type SendMessageResult =
	| { ok: true; clientMessageId: string; queuedOffline?: boolean }
	/** `told`: the person has already been told why. */
	| { ok: false; reason: 'no_socket' | 'empty' | 'no_channel' | 'queue_failed' | 'files_stay' | 'files_old_key'; told?: boolean };

/** Message fields as they may be sent and stored: plain addresses only. */
function plainOutgoing(options: Record<string, unknown>, textChanged: boolean): Record<string, unknown> {
	const plain = (fields: Record<string, unknown>): Record<string, unknown> => {
		const next = { ...fields };
		for (const key of ['fileUrl', 'gifUrl', 'emojiUrl']) if (typeof next[key] === 'string') next[key] = plainUploadUrl(next[key] as string);
		return next;
	};
	const next = plain(options);
	if (Array.isArray(next.files)) next.files = next.files.map((file) => (file && typeof file === 'object' ? plain(file) : file));
	// Marked places are positions in the text as it was.
	if (textChanged) delete next.entities;
	return next;
}

export async function sendMessage(
	channelId: string,
	content: string,
	type: MessageType = 'text',
	options: Record<string, unknown> = {},
	/** `filesFromElsewhere`: its files were uploaded in another room. `filesStillHere`: whoever sends them has them and can have them go up once more. */
	{ filesFromElsewhere = false, filesStillHere = false } = {}
): Promise<SendMessageResult> {
	if (!channelId || !groupMembership.acceptsContent(channelId)) return { ok: false, reason: 'no_channel' };
	// The secret part of a file link never leaves this device inside a message.
	const trimmed = plainUploadText(content.trim());
	options = plainOutgoing(options, trimmed !== content.trim());
	if (!trimmed && type === 'text') return { ok: false, reason: 'empty' };

	const server = normalizeServerUrl(getServerUrl());
	const generation = authSessionGeneration(server);
	const realm = groupMembership.realm();
	const guest = getGuestSessionId();
	const db = getWabiDB();
	const initialSocket = getSocket();
	if ((!initialSocket || !get(connected) || initialSocket.connected === false) && !db) {
		return { ok: false, reason: 'no_socket' };
	}

	let wireText = trimmed;
	let wireType: MessageType = type;
	let wireOptions: Record<string, unknown> = options;
	let e2eeEpoch: number | null = null;
	if (await shouldAttemptE2eeForChannel(channelId)) {
		try {
			const encrypted = await encryptMessageForChannel(channelId, trimmed, type, options);
			if (encrypted) {
				// A sealed chat takes only files that were sealed for it. One that lies open can have gone up a moment before the chat was sealed.
				const files = [...(options.fileUrl ? [options] : []), ...((options.files as Record<string, unknown>[] | undefined) ?? [])];
				if (files.some((file) => filesFromElsewhere || !file.attachmentEncryption)) return { ok: false, reason: 'files_stay' };
				// Whoever joined since they were sealed gets the key of this message and not the one of before.
				if (filesStillHere && files.some((file) => (file.attachmentEncryption as { epoch: number }).epoch !== encrypted.epoch)) return { ok: false, reason: 'files_old_key' };
				wireText = encrypted.wireText;
				wireType = encrypted.wireType as MessageType;
				wireOptions = encrypted.wireOptions;
				e2eeEpoch = encrypted.epoch;
			}
		} catch (error) {
			console.warn('[e2ee] send not encrypted:', error);
			showToast(encryptionFailureText(error, 'message'), 'error');
			return { ok: false, reason: 'queue_failed', told: true };
		}
	}
	const live = await neverWaits(channelId);
	const later = live ? null : db;
	// Encryption can cross a reconnect, logout, or server switch. A stale socket
	// must never receive a message prepared for another account or server.
	if (normalizeServerUrl(getServerUrl()) !== server || authSessionGeneration(server) !== generation ||
		groupMembership.realm() !== realm || getGuestSessionId() !== guest) {
		return { ok: false, reason: 'no_socket' };
	}
	if (!groupMembership.acceptsContent(channelId)) return { ok: false, reason: 'no_channel' };
	const sock = getSocket();
	const online = Boolean(sock && get(connected) && sock.connected !== false);
	if (!online && !later) return { ok: false, reason: 'no_socket' };

	const clientMessageId = createClientMessageId(channelId);
	const me = get(currentUser);
	const stableId =
		(typeof me?.dbUserId === 'number' && me.dbUserId > 0 ? `user-${me.dbUserId}` : null) ||
		me?.id || sock?.id || 'local';
	const {
		replyTo, isSpoiler, entities, gifUrl, emojiUrl, emojiName, fileUrl, fileName,
		fileSize, files, attachmentEncryption, attachmentStorage, smallCopy, encrypted, iv
	} = options as Partial<Message>;

	const optimisticMessage: Message = {
		id: clientMessageId,
		clientMessageId,
		user: me?.username || 'You',
		userId: stableId,
		senderStableId: stableId,
		color: me?.color || '#98D8C8',
		text: trimmed,
		timestamp: Date.now(),
		type,
		deliveryState: 'sending',
		...(replyTo !== undefined ? { replyTo } : {}),
		...(isSpoiler !== undefined ? { isSpoiler } : {}),
		...(entities !== undefined ? { entities } : {}),
		...(gifUrl !== undefined ? { gifUrl } : {}),
		...(emojiUrl !== undefined ? { emojiUrl } : {}),
		...(emojiName !== undefined ? { emojiName } : {}),
		...(fileUrl !== undefined ? { fileUrl } : {}),
		...(fileName !== undefined ? { fileName } : {}),
		...(fileSize !== undefined ? { fileSize } : {}),
		...(files !== undefined ? { files } : {}),
		...(attachmentEncryption !== undefined ? { attachmentEncryption } : {}),
		...(attachmentStorage !== undefined ? { attachmentStorage } : {}),
		...(smallCopy !== undefined ? { smallCopy } : {}),
		...(encrypted !== undefined ? { encrypted } : {}),
		...(iv !== undefined ? { iv } : {}),
		...(e2eeEpoch !== null ? { encrypted: true, e2ee: true, e2eeVerified: true, e2eeEpoch, [E2EE_OBSERVED]: true } : {})
	};
	// The server echoes this message back as its envelope; the sender's own text stays readable.
	if (e2eeEpoch !== null) {
		const { id: _id, clientMessageId: _cid, user: _user, userId: _uid, senderStableId: _sid, color: _color,
			timestamp: _ts, deliveryState: _state, ...sent } = optimisticMessage;
		rememberE2eeRead(optimisticMessage, wireText, sent);
	}
	addOwnRow(channelId, optimisticMessage);

	if (later && !online) {
		const groupRealm = groupMembership.realm();
		const lease = groupMembership.tracks(channelId) ? groupMembership.capture(channelId) : null;
		let sessionCurrent = true;
		const unsubscribe = onAuthSessionCleared(clearedServer => {
			if (normalizeServerUrl(clearedServer) === server) sessionCurrent = false;
		});
		const canUpdate = () => sessionCurrent && authSessionGeneration(server) === generation && normalizeServerUrl(getServerUrl()) === server &&
			groupMembership.realm() === groupRealm && getGuestSessionId() === guest && (!lease || groupMembership.current(lease));
		try {
			await later.enqueue({
				scopeId: 'corechat',
				type: 'send-message',
				payload: { ...wireOptions, channelId, text: wireText, type: wireType, clientMessageId }
			});
			if (canUpdate()) updateOptimisticMessage(
				channelId,
				(m) => m.clientMessageId === clientMessageId && m.deliveryState === 'sending' &&
					!messageDeliveries.has(getSocket() ?? {}, { channelId, clientMessageId }),
				{ deliveryState: 'queued', deliveryError: undefined }
			);
			if (canUpdate() && get(connected)) {
				void import('./wabidb/drain').then(({ drainOutboundQueue }) => {
					if (canUpdate() && get(connected)) return drainOutboundQueue();
				}).catch(error => console.warn('[queue] Could not dispatch newly queued message', error));
			}
			return { ok: true, clientMessageId, queuedOffline: true };
		} catch (error) {
			if (canUpdate()) updateOptimisticMessage(
				channelId,
				(m) => m.clientMessageId === clientMessageId,
				{ deliveryState: 'failed', deliveryError: error instanceof Error && error.message === MESSAGE_QUEUE_OWNERSHIP_ERROR
					? 'Not queued — offline messages require a signed-in account. Your draft is still available.'
					: 'Not queued — local storage failed. Your draft is still available.' }
			);
			return { ok: false, reason: 'queue_failed' };
		} finally { unsubscribe(); }
	}

	// `live`: whoever wrote it was told that nothing is kept here. A room that keeps its messages by now does not take it.
	const outgoing = { ...wireOptions, channelId, text: wireText, type: wireType, clientMessageId, ...(live ? { live } : {}) };
	const attemptedAt = Date.now();
	// No answer came: it goes into the queue, and the queue sends it again.
	_trackMessageDelivery(sock!, channelId, clientMessageId, undefined, db ? async (sentTo) => {
		await db.enqueue({ scopeId: 'corechat', type: 'send-message', payload: outgoing, attemptedAt, sentTo });
		if (get(connected)) await (await import('./wabidb/drain')).drainOutboundQueue();
	} : undefined);
	try {
		sock!.emit('message', outgoing);
	} catch {
		messageDeliveries.unconfirm(sock!, { channelId, clientMessageId });
		// In the queue it goes out by itself. The text must not wait in the composer as well.
		return db && serverKnowsRepeats(sock!) ? { ok: true, clientMessageId } : { ok: false, reason: 'no_socket' };
	}
	return { ok: true, clientMessageId };
}

/** No row on the screen says what became of this message, after a reload for instance. Then it is said like this. */
export function _tellIfNoRow(channelId: string, clientMessageId: string, text: string): void {
	const state = get(channelMessages);
	if (!runsOf(channelId).some((run) => state[run]?.some((row) => row.clientMessageId === clientMessageId))) showToast(text, 'error');
}

/** Rows that still say "Queued". Another tab may have sent theirs. */
export function _queuedRows(): Array<{ channelId: string; clientMessageId: string }> {
	return Object.entries(get(channelMessages)).flatMap(([run, rows]) => rows.flatMap((row) =>
		row.deliveryState === 'queued' && row.clientMessageId ? [{ channelId: roomOf(run), clientMessageId: row.clientMessageId }] : []));
}

/** `sendAgain` keeps the message for the next connection, when the server recognises one it already has. */
export function _trackMessageDelivery(sock: object, channelId: string, clientMessageId: string,
	onUnknown: () => void = () => {}, sendAgain?: (sentTo: string) => Promise<unknown>): void {
	const realm = groupMembership.realm();
	const lease = groupMembership.tracks(channelId) ? groupMembership.capture(channelId) : null;
	const server = normalizeServerUrl(getServerUrl());
	const guest = getGuestSessionId();
	let sessionCurrent = true;
	let unsubscribe = () => {};
	const stillHere = () => sessionCurrent && normalizeServerUrl(getServerUrl()) === server && groupMembership.realm() === realm &&
		getGuestSessionId() === guest && (!lease || groupMembership.current(lease));
	const show = (from: Message['deliveryState'], patch: Partial<Message>) =>
		updateOptimisticMessage(channelId, m => m.clientMessageId === clientMessageId && m.deliveryState === from, patch);
	const unconfirmed: Partial<Message> = { deliveryState: 'failed', deliveryError: UNCONFIRMED_MESSAGE, deliveryOutcome: 'unknown' };
	const cancel = messageDeliveries.start(sock, { channelId, clientMessageId }, () => {
		// Asked now: when it was sent, `init` may not have been there yet.
		const sentTo = serverKnowsRepeats(sock);
		if (sentTo && sendAgain) {
			if (!stillHere()) return;
			show('sending', { deliveryState: 'queued' });
			sendAgain(sentTo).catch((error) => {
				console.warn('[queue] Could not keep a message to send it again', error);
				if (stillHere()) show('queued', unconfirmed);
			});
			return;
		}
		if (stillHere()) show('sending', unconfirmed);
		onUnknown();
	}, () => unsubscribe(), serverKnowsRepeats(sock) ? PATIENT_RECEIPT_MS : undefined);
	unsubscribe = onAuthSessionCleared(clearedServer => {
		if (normalizeServerUrl(clearedServer) === server) { sessionCurrent = false; cancel(); }
	});
}

/** The row as it stood before an edit the server has not yet answered, so a refusal can restore it. */
const pendingEdits = new Map<string, { channelId: string; previous: Partial<Message> }>();

function rememberPendingEdit(channelId: string, messageId: string): void {
	// A second edit before the first is answered keeps the last state the server holds.
	if (pendingEdits.has(messageId)) return;
	const row = findRow(get(channelMessages), channelId, messageId) as any;
	if (!row) return;
	pendingEdits.set(messageId, {
		channelId,
		previous: {
			text: row.text, isEdited: row.isEdited, encrypted: row.encrypted, e2ee: row.e2ee,
			e2eeVerified: row.e2eeVerified, e2eeEpoch: row.e2eeEpoch,
			[E2EE_OBSERVED]: row[E2EE_OBSERVED], [E2EE_READ]: row[E2EE_READ]
		} as Partial<Message>
	});
}

/** The server accepted an edit of this message: its own text is now the truth. */
export function settlePendingEdit(messageId: string): void {
	pendingEdits.delete(messageId);
}

/** The server refused an edit (`edit-error`): put the previous text back and say why. False when no edit of it was pending. */
export function rejectPendingEdit(messageId: string, error?: string): boolean {
	const pending = pendingEdits.get(messageId);
	if (!pending) return false;
	pendingEdits.delete(messageId);
	updateOptimisticMessage(pending.channelId, (m) => m.id === messageId, pending.previous);
	showToast(error || 'Edit was not saved.', 'error');
	return true;
}

/** The id a message has now. It may have got its real one from the server after it was opened for editing. */
function presentId(channelId: string, messageId: string): string {
	if (!isUnsentRow({ id: messageId })) return messageId;
	const state = get(channelMessages);
	return runsOf(channelId).flatMap((key) => state[key] ?? [])
		.find((row) => row.clientMessageId === messageId && isOwnMessage(row, get(currentUser)))?.id ?? messageId;
}

/** True once the new words are on their way or wait for the connection. False when nothing changed; the person has been told why. */
export async function editMessage(channelId: string, messageId: string, newText: string): Promise<boolean> {
	const refused = (why: string) => {
		showToast(get(_)(`delivery.${why}`), 'error');
		return false;
	};
	const sock = getSocket();
	if (!sock || (!get(connected) && await neverWaits(channelId))) return refused('edit_offline');
	messageId = presentId(channelId, messageId);
	if (isUnsentRow({ id: messageId })) return refused('edit_too_early');
	const matches = (m: Message) => m.id === messageId;
	newText = plainUploadText(newText);

	let wireText = newText;
	if (await shouldAttemptE2eeForChannel(channelId)) {
		try {
			const row = findRow(get(channelMessages), channelId, messageId);
			const beside = sealedBesideWords(row);
			if (!beside) return refused('edit_not_open');
			const kept = { type: beside.type, options: plainOutgoing(beside.options, true) };
			const encrypted = await encryptMessageForChannel(channelId, newText, kept.type, kept.options);
			if (encrypted) wireText = encrypted.wireText;
			else if (isE2eeObserved(row)) throw new Error('A sealed message is never replaced by readable words.');
			// An encrypted edit marks the row (privacy/contentEgress.ts), even when it replaces an
			// older plaintext message: the new text must not reach previews or embeds before the echo.
			rememberPendingEdit(channelId, messageId);
			const sealed = encrypted ? { encrypted: true, e2ee: true, e2eeVerified: true, e2eeEpoch: encrypted.epoch } : {};
			updateOptimisticMessage(channelId, matches, {
				text: newText,
				isEdited: true,
				...sealed,
				...(encrypted ? { [E2EE_OBSERVED]: true, [E2EE_READ]: { envelope: wireText, fields: { ...kept.options, type: kept.type, text: newText, ...sealed } } } : {})
			});
		} catch (error) {
			console.warn('[e2ee] edit not encrypted:', error);
			showToast(encryptionFailureText(error, 'edit'), 'error');
			return false;
		}
	} else {
		rememberPendingEdit(channelId, messageId);
		updateOptimisticMessage(channelId, matches, { text: newText, isEdited: true });
	}

	const db = getWabiDB();
	const online = get(connected);
	if (db && !online) {
		try {
			await db.enqueue({
				scopeId: 'corechat',
				type: 'edit-message',
				payload: { channelId, messageId, newText: wireText }
			});
		} catch (error) {
			console.warn('[queue] Could not keep an edit for later:', error);
			const why = get(_)('delivery.edit_not_saved', { values: { reason: get(_)('delivery.why_not_kept') } });
			if (!rejectPendingEdit(messageId, why)) showToast(why, 'error');
			return false;
		}
		settlePendingEdit(messageId);
		updateOptimisticMessage(channelId, matches, { deliveryState: 'queued', deliveryError: undefined });
		return true;
	}
	sock.emit('edit-message', { channelId, messageId, newText: wireText });
	return true;
}

/** A row hidden by a delete the server has not yet answered, and where it stood, so a refusal can put it back. */
const pendingDeletes = new Map<string, { channelId: string; row: Message; places: Map<string, { nextId?: string; previousId?: string }> }>();

function rememberPendingDelete(channelId: string, messageId: string): void {
	const state = get(channelMessages);
	const row = findRow(state, channelId, messageId);
	if (!row) return;
	const places = new Map<string, { nextId?: string; previousId?: string }>();
	for (const key of runsOf(channelId)) {
		const rows = state[key] || [];
		const index = rows.findIndex((m) => m.id === messageId);
		if (index >= 0) places.set(key, { nextId: rows[index + 1]?.id, previousId: rows[index - 1]?.id });
	}
	pendingDeletes.set(messageId, { channelId, row, places });
}

/** The server removed this message (`message-deleted`): the copies of its files go too. Call it while the row is still known. */
export function forgetFilesOfMessage(channelId: string, messageId: string): void {
	forgetMediaCopies(filesOf(pendingDeletes.get(messageId)?.row ?? findRow(get(channelMessages), channelId, messageId)));
}

/** The server removed this message (`message-deleted`): nothing to restore. */
export function settlePendingDelete(messageId: string): void {
	pendingDeletes.delete(messageId);
}

/** The server refused a delete (`delete-error`): show the row again where it was and say why. False when no delete of it was pending. */
export function rejectPendingDelete(messageId: string, error?: string): boolean {
	const pending = pendingDeletes.get(messageId);
	if (!pending) return false;
	pendingDeletes.delete(messageId);
	channelMessages.update((msgs) => inRuns(msgs, [...pending.places.keys()].filter((key) => msgs[key]), (rows, key) => {
		const place = pending.places.get(key)!;
		if (rows.some((m) => m.id === messageId)) return rows;
		const next = place.nextId ? rows.findIndex((m) => m.id === place.nextId) : -1;
		const previous = place.previousId ? rows.findIndex((m) => m.id === place.previousId) : -1;
		// The view may show another part of the room by now. Then the row is not among what it shows.
		if (next < 0 && previous < 0 && rows.length) return rows;
		const at = next >= 0 ? next : previous + 1;
		return [...rows.slice(0, at), pending.row, ...rows.slice(at)];
	}));
	showToast(error || 'Message was not deleted.', 'error');
	return true;
}

export async function deleteMessage(channelId: string, messageId: string): Promise<void> {
	const sock = getSocket();
	if (!sock) return;
	rememberPendingDelete(channelId, messageId);
	removeOptimisticMessage(channelId, messageId);
	const db = getWabiDB();
	const online = get(connected);
	if (db && !online) {
		settlePendingDelete(messageId);
		await db.enqueue({ scopeId: 'corechat', type: 'delete-message', payload: { channelId, messageId } });
		return;
	}
	sock.emit('delete-message', { channelId, messageId });
}

export async function togglePinMessage(channelId: string, messageId: string): Promise<void> {
	const sock = getSocket();
	if (!sock) return;
	const db = getWabiDB();
	const online = get(connected);
	if (db && !online) {
		await db.enqueue({ scopeId: 'corechat', type: 'toggle-pin-message', payload: { channelId, messageId } });
		return;
	}
	sock.emit('toggle-pin-message', { channelId, messageId });
}

export function _incrementUnreadCount(channelId: string, messageId: string): void {
	channelUnreadCounts.update((counts) => ({ ...counts, [channelId]: (counts[channelId] || 0) + 1 }));
	unreadCount.update((count) => count + 1);
	lastReadMessageId.set(messageId);
	// Only the first one marks the spot; later arrivals must not move the divider down.
	if (!get(channelFirstUnread)[channelId]) channelFirstUnread.update((marks) => ({ ...marks, [channelId]: messageId }));
}
export function _appendOptimisticMessage(channelId: string, message: Message): void { addOwnRow(channelId, message); }
/** A row the server has given no id yet, or refused: no edit, reaction, reply or delete can reach it. */
export const isUnsentRow = (message: { id?: string }): boolean => String(message.id ?? '').startsWith('optimistic:');
/** Nobody here is inside this live room: what was said there goes. What this person could not send stays, or their words would be lost. */
export function _letGoOfLiveRoom(channelId: string): void {
	channelMessages.update((state) => runsOf(channelId).reduce((left, key) => {
		if (!left[key]) return left;
		const { [key]: rows, ...rest } = left;
		const unsent = rows.filter(isUnsentRow);
		return unsent.length ? { ...rest, [key]: unsent } : rest;
	}, state));
}
export function _removeOptimisticMessage(channelId: string, messageId: string): void { removeOptimisticMessage(channelId, messageId); }
export function _updateOptimisticMessage(channelId: string, matcher: (message: Message) => boolean, patch: Partial<Message>): void {
	updateOptimisticMessage(channelId, matcher, patch);
}
