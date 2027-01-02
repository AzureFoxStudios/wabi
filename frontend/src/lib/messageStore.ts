/**
 * messageStore.ts
 * Core message state and operations
 */

import { filesOf, forgetMediaCopies } from './fileLinks/mediaCopies';
import { plainUploadText, plainUploadUrl } from './fileLinks/uploadLinks';
import { writable, readable, get, type Readable } from 'svelte/store';
import type { Channel, Message } from './socket-types';
import type { MessageType } from '../../../packages/wabi-protocol/src/generated/MessageType';
import { getSocket, connected } from './socketConnection';
import { getWabiDB } from '$lib/wabidb';
import { getScopeState } from './wabidb/scopes/registry';
import { currentUser } from './presenceStore';
import { groupMembership } from './groupAccess';
import { authSessionGeneration, getGuestSessionId, onAuthSessionCleared } from './authSession';
import { getServerUrl, normalizeServerUrl } from './serverUrl';
import { isOwnMessage, messageDeliveries, PATIENT_RECEIPT_MS, serverKnowsRepeats, type MessageAcceptance, type MessageReceiptKey } from './messageDelivery';
import { MESSAGE_QUEUE_OWNERSHIP_ERROR } from './wabidb/queue/groupPolicy';
import type { DeletePayload } from './wabidb/types';
import { deleteRefusalText, sendRefusalText } from './limitRefusal';
import { E2EE_MESSAGE_PREFIX, encryptMessageForChannel, knownReadable, prepareIncomingE2eeMessage } from './e2ee';
import { E2EE_OBSERVED, isE2eeRead, keepE2eeRead, rememberE2eeRead } from './e2eeEnvelope';
import { shouldAttemptE2eeForChannelType } from './e2eeChannelPolicy';
import { isLiveRetention } from '../../../shared/messageRetention.js';
import { isLiveRoom } from './channelTypes';
import { keepsMessages } from './retentionDisplay';
import { findRow, inRuns, roomOf, rowsAt, runsOf } from './historyRuns';
import { byItsTime, isStoredRow, unsentLast } from './historyWindow';
import { showToast } from './toast';
import { E2eeElsewhereError, E2eeUnansweredError, encryptionFailureText } from './e2eeSendFailure';
import { wayOf } from './openWords';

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
				.catch((error) => { e2eeSeenText.delete(scanKey); console.warn('[e2ee] Message hydration failed', error); })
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
		// One that is in the room now goes before those that still are not.
		return changed ? unsentLast(nextMessages) : existing;
	}));
}

async function knownChannel(channelId: string): Promise<Channel | undefined> {
	const { channels } = await import('./channelStore');
	return get(channels).find((candidate) => candidate.id === channelId);
}

/**
 * Known shared channel types can safely bypass the private-room E2EE endpoint.
 * If the channel has not hydrated yet, keep the old fail-closed behavior and
 * attempt E2EE rather than assuming plaintext is allowed.
 */
export async function _shouldAttemptE2ee(channelId: string): Promise<boolean> {
	try {
		return shouldAttemptE2eeForChannelType((await knownChannel(channelId))?.type);
	} catch {
		return true;
	}
}

/** True as long as the account and the server are the ones of this moment. Encryption can cross a reconnect, a sign-out or a change of server. */
export function _sameSession(): () => boolean {
	const server = normalizeServerUrl(getServerUrl());
	const generation = authSessionGeneration(server);
	const realm = groupMembership.realm();
	const guest = getGuestSessionId();
	return () => normalizeServerUrl(getServerUrl()) === server && authSessionGeneration(server) === generation &&
		groupMembership.realm() === realm && getGuestSessionId() === guest;
}

type HowKept = { notLater: 'live_offline' | 'later_off' | null; meanwhile: 'disk' | 'memory' | null; noFiles: boolean };
/**
 * What this device keeps of something written in a room. `notLater`: why it cannot wait here for a connection.
 * `meanwhile`: where it is held while it is on its way. That may be a live room when nobody knows how long the
 * room keeps things (an older server does not say), so then nothing of it is written down. `before`: how it was when its
 * writer pressed the key. Where nothing was kept then, that holds, also when the room has changed while it was being sealed.
 */
export async function _howKept(channelId: string, before?: HowKept): Promise<HowKept> {
	const channel = await knownChannel(channelId).catch(() => undefined);
	const off = !getScopeState('corechat')?.enabled;
	const { notLater, meanwhile } = before?.notLater === 'live_offline' ? before : {
		notLater: isLiveRetention(channel?.autoDeleteAfter) ? 'live_offline' as const : off ? 'later_off' as const : null,
		meanwhile: off ? null : keepsMessages(channel) ? 'disk' as const : 'memory' as const
	};
	return { notLater, meanwhile, noFiles: isLiveRoom(channel) };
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

/** Whether a file goes along with a message. The server keeps nothing for a GIF, or a sticker. */
export const carriesFiles = ({ fileUrl, files }: Record<string, unknown>): boolean =>
	Boolean(fileUrl) || (Array.isArray(files) && files.length > 0);

export type SendMessageResult =
	| { ok: true; clientMessageId: string; queuedOffline?: boolean }
	/** `told`: the person has already been told why. */
	| { ok: false; reason: 'no_socket' | 'empty' | 'no_channel' | 'queue_failed' | 'files_stay' | 'files_old_key' | 'group_changed' | 'live'; told?: boolean };

/** Message fields as they may be sent and stored: plain addresses only. */
export function _plainOutgoing(options: Record<string, unknown>, textChanged: boolean): Record<string, unknown> {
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
	/**
	 * `filesFromElsewhere`: its files lie open, or were sealed for another room. `filesStillHere`: whoever sends them has
	 * them and can have them go up once more. `sealed`: it was sealed before, so it never goes open. `byItself`: nobody
	 * pressed a key for it just now, so no toast says why it cannot go, and it goes only to the people it was written for
	 * (`group`: the membership revision of that moment).
	 */
	{ filesFromElsewhere = false, filesStillHere = false, sealed = false, byItself }: { filesFromElsewhere?: boolean; filesStillHere?: boolean; sealed?: boolean; byItself?: { group?: string } } = {}
): Promise<SendMessageResult> {
	if (!channelId || !groupMembership.acceptsContent(channelId)) return { ok: false, reason: 'no_channel' };
	// The secret part of a file link never leaves this device inside a message.
	const trimmed = plainUploadText(content.trim());
	options = _plainOutgoing(options, trimmed !== content.trim());
	if (!trimmed && type === 'text') return { ok: false, reason: 'empty' };

	const sameSession = _sameSession();
	/** The people it is written for, as they are now. Until it leaves, somebody can have joined. */
	const group = byItself?.group ?? (groupMembership.tracks(channelId) ? groupMembership.revision(channelId) ?? undefined : undefined);
	const told = !byItself;
	const tell = (text: string) => { if (told) showToast(text, 'error'); };
	/** There is no connection, and nothing may wait here for the next one. */
	const neither = (code: string): SendMessageResult => {
		tell(sendRefusalText({ code }) ?? 'Not sent.');
		return { ok: false, reason: 'no_socket', told };
	};
	const db = getWabiDB();
	const initialSocket = getSocket();
	if ((!initialSocket || !get(connected) || initialSocket.connected === false) && !db) {
		return { ok: false, reason: 'no_socket' };
	}

	let wireText = trimmed;
	let wireType: MessageType = type;
	let wireOptions: Record<string, unknown> = options;
	let e2eeEpoch: number | null = null;
	/** Nobody said in time how the conversation stands. So it stays here until somebody does (openWords.ts), as it would without a connection. */
	let waits = false;
	let atFirst: HowKept | undefined;
	if (await _shouldAttemptE2ee(channelId)) {
		const { notLater } = atFirst = await _howKept(channelId);
		const now = getSocket();
		// Then that is the reason, and how the conversation stands is not asked at all.
		if (notLater && !byItself && !(now && get(connected) && now.connected !== false)) return neither(notLater);
		const canWait = Boolean(db) && !byItself && !sealed && !notLater;
		try {
			const encrypted = await encryptMessageForChannel(channelId, trimmed, type, options, canWait);
			if (!encrypted && sealed) throw new Error('A sealed message never goes out readable.');
			if (encrypted) {
				// A sealed chat takes only files that were sealed for it. One that lies open can have gone up a moment before the chat was sealed.
				const files = [...(options.fileUrl ? [options] : []), ...((options.files as Record<string, unknown>[] | undefined) ?? [])];
				if (files.some((file) => filesFromElsewhere || !file.attachmentEncryption)) return { ok: false, reason: 'files_stay' };
				// Whoever joined since they were sealed gets the key of this message and not the one of before.
				if (filesStillHere && files.some((file) => (file.attachmentEncryption as { epoch: number }).epoch !== encrypted.epoch)) return { ok: false, reason: 'files_old_key' };
				if (byItself?.group !== undefined && encrypted.membershipRevision !== byItself.group) return { ok: false, reason: 'group_changed' };
				wireText = encrypted.wireText;
				wireType = encrypted.wireType as MessageType;
				wireOptions = encrypted.wireOptions;
				e2eeEpoch = encrypted.epoch;
			}
		} catch (error) {
			// The view it was written in is gone, so nobody is told anything.
			if (error instanceof E2eeElsewhereError) return { ok: false, reason: 'no_socket', told: true };
			waits = canWait && error instanceof E2eeUnansweredError && knownReadable(channelId);
			if (!waits) {
				console.warn('[e2ee] send not encrypted:', error);
				tell(encryptionFailureText(error, 'message'));
				return { ok: false, reason: 'queue_failed', told };
			}
		}
	}
	const { notLater, meanwhile, noFiles } = await _howKept(channelId, atFirst);
	// A stale socket must never receive a message prepared for another account or server.
	if (!sameSession()) return { ok: false, reason: 'no_socket' };
	if (!groupMembership.acceptsContent(channelId)) return { ok: false, reason: 'no_channel' };
	// The room can have been set to Live since the files were picked, or since the message was written.
	if (noFiles && carriesFiles(options)) {
		tell(sendRefusalText({ code: 'live_no_files' }) ?? 'Not sent.');
		return { ok: false, reason: 'live', told };
	}
	const later = notLater ? null : db;
	const sock = getSocket();
	const stands = Boolean(sock && get(connected) && sock.connected !== false);
	/** Nobody has said over the connection that stands now that it may go there as it is. */
	const unsaid = stands && !waits && wayOf(channelId, wireText) !== 'go';
	const online = stands && !waits && !unsaid;
	/** What was written there before has not left yet. So this one goes after it, through the queue. */
	const behind = online && later !== null && !byItself && earlierWaits(channelId);
	// The one it replaces is still here, and waits in its place (unsentMessages.ts).
	if (!online && (!db || byItself)) return { ok: false, reason: 'no_socket' };
	if (unsaid && notLater) {
		tell(encryptionFailureText(new E2eeUnansweredError(null), 'message'));
		return { ok: false, reason: 'queue_failed', told };
	}
	if (!online && notLater) return neither(notLater);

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
	// A room that keeps its messages by now does not take it.
	const live = notLater === 'live_offline';
	const payload = { ...wireOptions, channelId, text: wireText, type: wireType, clientMessageId, ...(live ? { live } : {}) };
	addOwnRow(channelId, optimisticMessage);

	if (later && (!online || behind)) {
		const server = normalizeServerUrl(getServerUrl());
		const lease = groupMembership.tracks(channelId) ? groupMembership.capture(channelId) : null;
		let sessionCurrent = true;
		const unsubscribe = onAuthSessionCleared(clearedServer => {
			if (normalizeServerUrl(clearedServer) === server) sessionCurrent = false;
		});
		const canUpdate = () => sessionCurrent && sameSession() && (!lease || groupMembership.current(lease));
		try {
			await later.enqueue({ scopeId: 'corechat', type: 'send-message', payload }, group);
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
			return { ok: true, clientMessageId, ...(online ? {} : { queuedOffline: true }) };
		} catch (error) {
			console.warn('[queue] Could not keep a message for later:', error);
			if (!canUpdate()) return { ok: false, reason: 'queue_failed' };
			// With a connection it leaves all the same: better out of turn than not at all.
			if (!online || getSocket() !== sock || !get(connected)) {
				// Whoever sent it still has the words and the files: a row here would only repeat them.
				removeOptimisticMessage(channelId, clientMessageId);
				const code = error instanceof Error && error.message === MESSAGE_QUEUE_OWNERSHIP_ERROR ? 'needs_account' : 'not_kept';
				tell(sendRefusalText({ code }) ?? 'Not sent.');
				return { ok: false, reason: 'queue_failed', told };
			}
		} finally { unsubscribe(); }
	}

	_trackMessageDelivery(sock!, channelId, clientMessageId);
	let left = true;
	try { sock!.emit('message', payload); } catch { left = false; }
	// Written down while it is on its way, never before: a slow disk must not hold a message up.
	const sentTo = serverKnowsRepeats(sock!) || undefined;
	const noted = meanwhile ? db?.noteAttempt(payload, sentTo, meanwhile === 'disk', group, live) : undefined;
	noted?.catch((error) => console.warn('[queue] Could not keep what is being sent', error));
	if (left) return { ok: true, clientMessageId };
	messageDeliveries.unconfirm(sock!, { channelId, clientMessageId });
	// One that goes again by itself must not wait in the message box as well.
	return noted && sentTo ? { ok: true, clientMessageId } : { ok: false, reason: 'no_socket' };
}

/** The server has a message of this person: its row gets the name and the time it has there. */
export function _accepted({ channelId, clientMessageId, messageId, timestamp }: MessageAcceptance): void {
	updateOptimisticMessage(channelId, (message) => message.clientMessageId === clientMessageId && isOwnMessage(message, get(currentUser)) &&
		(!isStoredRow(message) || message.id === messageId),
		{ id: messageId, timestamp, deliveryState: undefined, deliveryError: undefined, deliveryOutcome: undefined });
	// Sent a second time, it may have come with the room's messages already: then it stands here twice.
	// The server's row has its place among the others and everything that happened to it since.
	channelMessages.update((state) => inRuns(state, runsOf(channelId), (rows) => {
		const [first, ...more] = rows.filter((row) => row.id === messageId);
		if (!more.length) return byItsTime(rows, messageId);
		const kept = [first, ...more].find((row) => row.clientMessageId !== clientMessageId) ?? first;
		return rows.filter((row) => row === kept || row.id !== messageId).map((row) => (row === kept ? { ...row, clientMessageId } : row));
	}));
}

/** On its way, and nobody has answered: whether it arrived is being found out. */
export const NO_ANSWER_YET = { deliveryState: 'sending', deliveryOutcome: 'unknown', deliveryError: undefined } satisfies Partial<Message>;

/** Finds out what became of a message without an answer. Set by unsentMessages.ts, which imports this module. */
let lookFor: (message: MessageReceiptKey, sock: object) => void = () => {};
export function whenUnanswered(look: typeof lookFor): void { lookFor = look; }
/** Whether something that was written in a room before still has to leave. Set by unsentMessages.ts too. */
let earlierWaits: (channelId: string) => boolean = () => false;
export function whenEarlierWaits(ask: typeof earlierWaits): void { earlierWaits = ask; }

/** The server answers in time, or whether the message arrived has to be found out. */
export function _trackMessageDelivery(sock: object, channelId: string, clientMessageId: string): void {
	const realm = groupMembership.realm();
	const lease = groupMembership.tracks(channelId) ? groupMembership.capture(channelId) : null;
	const server = normalizeServerUrl(getServerUrl());
	const guest = getGuestSessionId();
	let sessionCurrent = true;
	let unsubscribe = () => {};
	const cancel = messageDeliveries.start(sock, { channelId, clientMessageId }, () => {
		if (sessionCurrent && normalizeServerUrl(getServerUrl()) === server && groupMembership.realm() === realm &&
			getGuestSessionId() === guest && (!lease || groupMembership.current(lease))) {
			updateOptimisticMessage(channelId, m => m.clientMessageId === clientMessageId && m.deliveryState === 'sending', NO_ANSWER_YET);
			lookFor({ channelId, clientMessageId }, sock);
		}
	}, () => unsubscribe(), serverKnowsRepeats(sock) ? PATIENT_RECEIPT_MS : undefined);
	unsubscribe = onAuthSessionCleared(clearedServer => {
		if (normalizeServerUrl(clearedServer) === server) { sessionCurrent = false; cancel(); }
	});
}

/** A row hidden by a delete the server has not yet answered, where it stood, and the way back for what else went with it, so a refusal can put it back. */
const pendingDeletes = new Map<string, { channelId: string; row: Message; places: Map<string, { nextId?: string; previousId?: string }>; putBack: () => void }>();

function rememberPendingDelete(channelId: string, messageId: string, putBack: () => void): void {
	const state = get(channelMessages);
	const row = findRow(state, channelId, messageId);
	if (!row) return;
	const places = new Map<string, { nextId?: string; previousId?: string }>();
	for (const key of runsOf(channelId)) {
		const rows = state[key] || [];
		const index = rows.findIndex((m) => m.id === messageId);
		if (index >= 0) places.set(key, { nextId: rows[index + 1]?.id, previousId: rows[index - 1]?.id });
	}
	pendingDeletes.set(messageId, { channelId, row, places, putBack });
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
	pending.putBack();
	showToast(error || 'Message was not deleted.', 'error');
	return true;
}

/** What each connection was asked to delete: the room of each message, or null once the server has answered. */
const askedToDelete = new WeakMap<object, Map<string, string | null>>();
export const _askedToDelete = (sock: object, messageId: string): boolean => askedToDelete.get(sock)?.has(messageId) ?? false;
/** Without an answer the next connection is asked again (wabidb/drain.ts). What is gone stays gone. */
export function _askToDelete(sock: NonNullable<ReturnType<typeof getSocket>>, { channelId, messageId }: DeletePayload): void {
	askedToDelete.set(sock, (askedToDelete.get(sock) ?? new Map<string, string | null>()).set(messageId, channelId));
	sock.emit('delete-message', { channelId, messageId });
}
/** The server has answered. Nothing of it waits here any more. */
export function _deleteAnswered(sock: object, messageId: string): void {
	if (!_askedToDelete(sock, messageId)) return;
	askedToDelete.get(sock)!.set(messageId, null);
	void getWabiDB()?.settleDelete(messageId).catch((error) => console.warn('[queue] Could not record the answer to a delete', error));
}
/**
 * The server did not delete a message (`delete-error`). One that it does not find is gone already, and that is what was
 * asked for. Without a message it means the whole room. False when nothing of that was asked here.
 */
export function _deleteRefused(sock: object, answer: { messageId?: string; channelId?: string; code?: string; error?: string }): boolean {
	const { messageId, channelId, error = '' } = answer;
	const asked = messageId ? [messageId] : [...askedToDelete.get(sock) ?? []].filter(([, room]) => room === channelId).map(([id]) => id);
	const ours = asked.filter((id) => pendingDeletes.has(id) || _askedToDelete(sock, id));
	for (const id of ours) {
		if (/^message not found/i.test(error)) { forgetFilesOfMessage(channelId ?? '', id); settlePendingDelete(id); }
		else _notDeleted(id, messageId ? answer : { code: 'access_denied' });
		_deleteAnswered(sock, id);
	}
	return ours.length > 0;
}
/** It is still there. Its row comes back, if this page knows it, and its writer hears why. */
export function _notDeleted(messageId: string, why: { code?: string; error?: string }): void {
	const words = deleteRefusalText(why);
	if (!rejectPendingDelete(messageId, words)) showToast(words, 'error');
}

/** What else is known of a message its writer removes, and the way back. Set by unsentMessages.ts, which imports this module. */
let letGo: (messageId: string) => () => void = () => () => {};
export function whenDeleting(forget: typeof letGo): void { letGo = forget; }

export async function deleteMessage(channelId: string, messageId: string): Promise<void> {
	const sock = getSocket();
	const db = getWabiDB();
	// Between two attempts to connect there is no socket at all.
	const online = sock && get(connected);
	if (!online && !db) return;
	// An edit goes first: should the message stay, its row comes back as the server has it, and then the edit.
	rememberPendingDelete(channelId, messageId, letGo(messageId));
	removeOptimisticMessage(channelId, messageId);
	if (online) _askToDelete(sock, { channelId, messageId });
	try { await db?.keepDelete({ channelId, messageId }, Boolean(online)); }
	catch (error) {
		console.warn('[queue] Could not keep a delete:', error);
		const code = error instanceof Error && error.message === MESSAGE_QUEUE_OWNERSHIP_ERROR ? 'needs_account' : 'not_kept';
		if (!online) rejectPendingDelete(messageId, deleteRefusalText({ code }));
	}
}

export async function togglePinMessage(channelId: string, messageId: string): Promise<void> {
	const sock = getSocket();
	const db = getWabiDB();
	const online = sock && get(connected);
	if (!online && !db) return;
	if (db && !online) {
		await db.enqueue({ scopeId: 'corechat', type: 'toggle-pin-message', payload: { channelId, messageId } });
		return;
	}
	sock!.emit('toggle-pin-message', { channelId, messageId });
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
