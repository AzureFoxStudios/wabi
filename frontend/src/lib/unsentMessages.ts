/**
 * Messages written here that the server has not confirmed. The queue on this device holds them
 * (wabidb/queue), so they outlive the page. This module puts each one into its room, finds out what
 * became of one whose answer never came, and says so when nobody has that room open.
 *
 * A server that posts a message only once, however often it comes, gets it again by itself (`_goesAgain`).
 * For any other its room is asked. Where nobody knows in the end whether one arrived, sending it again is
 * its writer's decision (`sendAgain`). One that the server refused is not there: what the app can put
 * right itself, it puts right, once (`_messageRefused`). Edits can go twice; they have a module of their
 * own (messageEdits.ts), which this one starts and which waits for the same rooms.
 */
import { derived, get, writable, type Readable } from 'svelte/store';
import type { Message } from './socket-types';
import type { MessageType } from '../../../packages/wabi-protocol/src/generated/MessageType';
import type { DeletePayload, MessagePayload, QueueChange, QueuedAction } from './wabidb/types';
import { getWabiDB, openWabiDB } from './wabidb';
import { drainOutboundQueue } from './wabidb/drain';
import { groupQueueDecision, isKeptDelete, MESSAGE_QUEUE_ACTIONS } from './wabidb/queue/groupPolicy';
import { ensureChannelMembership } from './api/channelAccess';
import { onAuthSessionCleared } from './authSession';
import { lineFailed } from './channelMembership';
import { connected, getSocket } from './socketConnection';
// The same store, from where it lives: `waitingMessages` is made while socketConnection.ts may still be loading.
import { connected as lineStands } from './socketConnectionState';
import { atLiveDoor, channels, joinChannel, roomsOnScreen, whenWordsWait } from './channelStore';
import { groupMembership } from './groupAccess';
import { currentUser } from './presenceStore';
import { findRow, inRuns, runsOf } from './historyRuns';
import { isLocalRow, isStoredRow } from './historyWindow';
import {
	isOwnMessage, mayGoAgain, messageDeliveries, PATIENT_RECEIPT_MS, serverKnowsRepeats, UNCONFIRMED_MESSAGE, type MessageFailure, type MessageReceiptKey, type MessageSettlement
} from './messageDelivery';
import { forgetReadable, prepareIncomingE2eeMessage } from './e2ee';
import { wayOf, whenOpenWordsWait } from './openWords';
import { isE2eeEnvelopeText, keepE2eeRead, sealedBesideWords, sealedFields, sealedForGroup, wireTextOf } from './e2eeEnvelope';
import { isPrivateConversationType } from './privacy/privacyState';
import { _ } from './i18n';
import { keepsMessages } from './retentionDisplay';
import { refusalReason, sendRefusalText } from './limitRefusal';
import { keepsNoFiles } from './writeElsewhere';
import { _editsElsewhere, _editsGoOn, _editsInOtherWords, _editsWait, _editsWithoutRoom, _openEditsWait, _readEdits, _repaintEdits, _roomsWithEdits, _wentAs, _withoutItsEdit } from './messageEdits';
import {
	carriesFiles, channelMessages, NO_ANSWER_YET, sendMessage, whenDeleting, whenEarlierWaits, whenUnanswered, _accepted, _askedToDelete, _howKept, _removeOptimisticMessage, _sameSession, _updateOptimisticMessage, type SendMessageResult
} from './messageStore';

/** How long is waited for what, in milliseconds. */
export const patience = {
	/** A line that stands but gives no answer: then the room itself is asked. */
	ask: 45_000,
	/** The room came without the message: the server may still be working through what the old line brought. */
	late: 20_000
};
/** After this the server has long worked through what an old line brought. */
const SETTLED_MS = 2 * 60_000;
/** Another tab that sends one hears the answer in this time, as this one does (messageDelivery.ts). */
const ANSWER_MS = 15_000;
/** Two clocks are never quite the same. */
const CLOCKS_MS = 10_000;

const kept = writable<QueuedAction[]>([]);
/** This account's messages on this device: waiting, on their way, or not sent. The oldest first. */
export const unsentMessages: Readable<QueuedAction[]> = { subscribe: kept.subscribe };
/** How many of them go by themselves as soon as there is a connection: also one without an answer, if its server posts it only once. */
export const waitingMessages: Readable<number> = derived([kept, lineStands], ([all, stands]) =>
	all.filter((action) => action.status === 'pending' && (action.attemptedAt === undefined || (!stands && action.sentTo))).length);

const of = (action: QueuedAction): MessagePayload => action.payload as MessagePayload;
const keptIn = (channelId: string): QueuedAction[] => get(kept).filter((action) => of(action).channelId === channelId);
const isAccountOwned = (action: QueuedAction, realm: string): boolean =>
	MESSAGE_QUEUE_ACTIONS.has(action.type) && action.status !== 'synced' && action.authority?.realm === realm &&
	Boolean(of(action)?.channelId && of(action).clientMessageId);
/** Sent, and nobody knows whether it arrived. */
const isUndecided = (action: QueuedAction): boolean => action.status === 'pending' && action.attemptedAt !== undefined && !isUnderWay(of(action));
/** This tab sent it a moment ago and still waits for the answer, or is just putting it right or sending it once more. */
const isUnderWay = (key: { channelId: string; clientMessageId?: string }): boolean =>
	[mending, goingAgain].some((ids) => ids.has(key.clientMessageId ?? '')) || messageDeliveries.has(getSocket() ?? {}, key as MessageReceiptKey);
/** Somebody deleted a message, and this line has not been asked to. Or a whole chat, and that has not left yet. `here`: as in `read`. What another tab asks a server for, it has just asked for. */
const waitsToDelete = (action: QueuedAction, here: boolean): boolean => action.status === 'pending' && action.authority?.realm === groupMembership.realm() &&
	(action.attemptedAt === undefined ? isKeptDelete(action) || action.type === 'delete-dm' : here && isKeptDelete(action)) &&
	!_askedToDelete(getSocket() ?? {}, (action.payload as DeletePayload).messageId);

// ---------------------------------------------------------------- the queue, and the rows that show it

let reading = 0;
let readFor: string | null | undefined;
/** Private chats that somebody deleted here, and the server has not answered. What is written there now goes after that, or it would go with the chat. */
let deletedChats = new Set<string>();
/** The last account this page belonged to. While it is being signed out, nobody is signed in any more. */
let whose: string | null = null;
/** Read the queue again. What was read before a newer change is thrown away. */
async function read(here: boolean): Promise<void> {
	const turn = ++reading;
	const realm = groupMembership.realm();
	const all = realm ? await getWabiDB()?.listQueue() ?? [] : [];
	if (turn !== reading || groupMembership.realm() !== realm) return;
	const before = get(kept);
	// What was there when the page opened is no news.
	const news = here && readFor === realm;
	readFor = realm;
	whose = realm ?? whose;
	deletedChats = new Set(all.filter(({ type, status, authority }) => type === 'delete-dm' && status === 'pending' && authority?.realm === realm)
		.map(({ payload }) => (payload as { channelId: string }).channelId));
	const now = realm ? all.filter((action) => isAccountOwned(action, realm)).sort((a, b) => a.createdAt - b.createdAt) : [];
	kept.set(now);
	// Accepted, taken back or removed, maybe in another tab. A row that the server confirmed has its id and stays.
	const still = new Set(now.map((action) => action.id));
	for (const action of before) if (!still.has(action.id)) {
		_removeOptimisticMessage(of(action).channelId, of(action).clientMessageId);
		goingAgain.delete(of(action).clientMessageId);
	}
	for (const action of now) place(action);
	if (news) for (const action of now) {
		const known = before.find((earlier) => earlier.id === action.id);
		const { channelId, clientMessageId } = of(action);
		if (action.status !== 'failed' || known?.status === 'failed' || mending.has(clientMessageId)) continue;
		tellOf(channelId, clientMessageId, action.deliveryOutcome === 'unknown' ? null : inWords(action.reason, action.error));
	}
	// Written in another tab, or put back, or written down only when its line was gone. Nobody else may be left to send it, and this line can.
	if (get(connected) && (now.some((action) => action.status === 'pending' && action.attemptedAt === undefined) || all.some((action) => waitsToDelete(action, here)))) {
		void drainOutboundQueue();
	}
}
/** The messages, and the edits. Gives back the rooms of edits that are new here. `here`: this tab changed the queue. */
async function readAll(here: boolean): Promise<string[]> {
	const [, rooms] = await Promise.all([read(here), _readEdits(here)]);
	lookAfterOthers();
	return rooms;
}
const notRead = (error: unknown) => console.warn('[queue] Could not read what waits on this device', error);

/** Follow the queue from now on. Returns the way to stop. */
export function followUnsentMessages(): () => void {
	whenUnanswered(nobodyAnswered);
	whenEarlierWaits(goesFirst);
	whenDeleting(_withoutItsEdit);
	whenWordsWait({ wait: waitsFor, noWay: noRoom });
	whenOpenWordsWait({ wait: (channelId) => openWordsWait(channelId) || _openEditsWait(channelId), goOn, noWay: notInside });
	/** Signed in just now, or the page is new: the rooms can be here before the queue has been read. */
	const start = () => void readAll(false).then(() => _askAboutUnanswered()).catch(notRead);
	const changed: QueueChange = (here, accepted) => {
		if (accepted && accepted.realm === groupMembership.realm()) _accepted(accepted);
		void readAll(here).then((rooms) => rooms.forEach((channelId) => _askAboutUnanswered(channelId))).catch(notRead);
	};
	let over = false;
	let stop: Array<() => void> = [];
	void openWabiDB().then((db) => {
		if (over) return;
		stop = [db.onChange(changed), groupMembership.onContextChanged(start), connected.subscribe(_repaintEdits), _.subscribe(inOtherWords),
			onAuthSessionCleared((server) => void db.signedOut(server, whose).catch(notRead))];
		start();
	}).catch(notRead);
	return () => {
		over = true;
		stop.forEach((end) => end());
		// Whoever sits here next has nothing to do with it, and the label in the corner counts on.
		reading++;
		readFor = undefined;
		whose = null;
		clearTimeout(others);
		deletedChats.clear();
		kept.set([]);
	};
}

/** Wabi speaks another language now, and so does what it says about a message that was not sent. */
function inOtherWords(): void {
	_editsInOtherWords();
	for (const action of get(kept)) if (action.status === 'failed' && action.reason) _updateOptimisticMessage(of(action).channelId,
		(row) => row.clientMessageId === of(action).clientMessageId && row.deliveryState === 'failed' && row.deliveryOutcome !== 'unknown', stateOf(action));
}

const NOBODY_KNOWS = { deliveryState: 'failed', deliveryOutcome: 'unknown', deliveryError: undefined } satisfies Partial<Message>;
const WAITS = { deliveryState: 'queued', deliveryOutcome: undefined, deliveryError: undefined } satisfies Partial<Message>;
const ON_ITS_WAY = { deliveryState: 'sending', deliveryOutcome: undefined, deliveryError: undefined } satisfies Partial<Message>;
/** What a row says about its message. */
function stateOf(action: QueuedAction): Partial<Message> {
	if (action.status === 'failed' && !mending.has(of(action).clientMessageId)) {
		return action.deliveryOutcome === 'unknown' ? NOBODY_KNOWS
			: { deliveryState: 'failed', deliveryOutcome: 'rejected', deliveryError: sendRefusalText({ code: action.reason }) ?? action.error };
	}
	if (action.attemptedAt === undefined) return WAITS;
	return isUndecided(action) && Date.now() - action.attemptedAt > ANSWER_MS ? NO_ANSWER_YET : ON_ITS_WAY;
}

function rowOf(action: QueuedAction): Message {
	const { channelId: _channel, clientMessageId, text, type, ...fields } = of(action);
	const [, account] = JSON.parse(action.authority!.realm) as [string, string];
	const me = get(currentUser);
	return {
		// An envelope is opened like any other (messageStore.ts), and what it holds comes with it.
		...(isE2eeEnvelopeText(text) ? { encrypted: true } : sealedFields(fields)),
		id: clientMessageId, clientMessageId, text, type,
		user: me?.username ?? '', userId: `user-${account}`, senderStableId: `user-${account}`, color: me?.color ?? '#98D8C8',
		timestamp: action.createdAt,
		...stateOf(action)
	} as Message;
}

/** The same for a place that is not its room, opened if it was sealed. */
export async function unsentRow(action: QueuedAction): Promise<Message> {
	const row = rowOf(action);
	return row.encrypted ? prepareIncomingE2eeMessage(of(action).channelId, row).catch(() => row) : row;
}

/** An older Wabi did not say why one was not sent. Those are listed in Settings, not dug up in their room. */
export const isInItsRoom = (action: QueuedAction): boolean => action.status !== 'failed' || Boolean(action.reason);

/** The room shows what the queue holds, once it is here. */
function place(action: QueuedAction): void {
	const { channelId, clientMessageId } = of(action);
	const rows = get(channelMessages)[channelId];
	if (!rows || goingAgain.has(clientMessageId)) return;
	const row = rows.find((message) => message.clientMessageId === clientMessageId);
	if (!row) {
		if (!isInItsRoom(action)) return;
		const added = rowOf(action);
		channelMessages.update((state) => inRuns(state, runsOf(channelId), (held) =>
			held.some((message) => message.clientMessageId === clientMessageId) ? held : [...held, added]));
		return;
	}
	// The room had the server's copy before this device had written down that it was sent.
	if (!row.deliveryState && isStoredRow(row) && action.attemptedAt !== undefined) return settle(channelId, clientMessageId, isThere(row));
	const next = stateOf(action);
	// The row can know more than the queue: this tab sends, and hears an answer, before that is written down.
	const ahead = next.deliveryState === 'queued' ? isUnderWay(of(action)) : next.deliveryState === 'sending' && row.deliveryState === 'failed';
	const same = row.deliveryState === next.deliveryState && (next.deliveryState !== 'failed' || row.deliveryOutcome === next.deliveryOutcome);
	if (isLocalRow(row) && !same && !ahead) _updateOptimisticMessage(channelId, (message) => message.id === row.id, next);
}

// ---------------------------------------------------------------- an answer that never came

/** What went again over each line. */
const repeats = new WeakMap<object, Set<string>>();
export function _noteRepeat(sock: object, clientMessageId: string): void { repeats.set(sock, (repeats.get(sock) ?? new Set()).add(clientMessageId)); }
/** A refusal says nothing about the first one then: that one may be there. */
export const _wentAgain = (sock: object, clientMessageId: string): boolean => repeats.get(sock)?.has(clientMessageId) ?? false;

/** How it is now, from the list of rooms. */
export const _roomKeeps = (channelId: string): boolean => keepsMessages(get(channels).find((channel) => channel.id === channelId));

/** The room was set to Live since, and no file goes there. */
export const _filesStay = (payload: MessagePayload): boolean => carriesFiles(payload) && keepsNoFiles(payload.channelId);

/**
 * Sent, and no answer came: it goes again by itself, once over each line, to a server that posts it only once
 * (`mayGoAgain`). Not into a group that changed since, no open words into a conversation that is sealed by now, and
 * no file into a live room.
 */
export function _goesAgain(action: QueuedAction): boolean {
	const sock = getSocket();
	const { channelId, clientMessageId, text } = of(action);
	return sock !== null && action.status === 'pending' && !isUnderWay(of(action)) && !_wentAgain(sock, clientMessageId) &&
		groupQueueDecision(action, groupMembership) === 'send' && wayOf(channelId, text) !== 'seal' && !_filesStay(of(action)) && mayGoAgain(sock, action, _roomKeeps(channelId));
}
const goesAgain = ({ channelId, clientMessageId }: MessageReceiptKey): boolean =>
	keptIn(channelId).some((action) => of(action).clientMessageId === clientMessageId && _goesAgain(action));
/** Something written there before goes out by itself and has not left over this line: it waits, is being put right, or goes once more. Before `init` nobody knows whether it does. */
const goesFirst = (channelId: string): boolean => turns.has(channelId) || deletedChats.has(channelId) || keptIn(channelId).some((action) =>
	action.status === 'pending' && !isUnderWay(of(action)) &&
	(action.attemptedAt === undefined || _goesAgain(action) || (Boolean(action.sentTo) && serverKnowsRepeats(getSocket() ?? {}) === undefined)));

/** What is waited for before the room of a message is asked, or a room once more. A later try begins this anew. */
const asking = new Map<string, ReturnType<typeof setTimeout>>();
/**
 * No answer came. Over a line that still stands it goes again at once, where that can be. When that brings nothing
 * either, the room is asked. After a lost line, the next one does all this.
 */
function nobodyAnswered({ channelId, clientMessageId }: MessageReceiptKey, sock: object): void {
	const stands = () => getSocket() === sock && get(connected);
	const sentTo = serverKnowsRepeats(sock);
	if (sentTo) void getWabiDB()?.noteSentTo(clientMessageId, sentTo).then(() => { if (stands()) return drainOutboundQueue(); })
		.catch((error) => console.warn('[queue] Could not send a message again', error));
	clearTimeout(asking.get(clientMessageId));
	asking.set(clientMessageId, setTimeout(() => {
		asking.delete(clientMessageId);
		if (!stands() || !unanswered(channelId).includes(clientMessageId)) return;
		if (atLiveDoor(channelId)) noRoom(channelId);
		else void joinChannel(channelId);
	}, patience.ask));
}

const waitsFor = (channelId: string): boolean => unanswered(channelId).length > 0 || _editsWait(channelId);
/** The server was asked for a room and did not give it. What only that room can tell is asked for again later, if it may come then. */
export function _roomNotGiven(channelId: string, error = ''): void {
	if (!/could not be loaded|authentication required/i.test(error)) { noRoom(channelId); return; }
	const sock = getSocket();
	clearTimeout(asking.get(channelId));
	asking.set(channelId, setTimeout(() => {
		asking.delete(channelId);
		if (getSocket() === sock && get(connected) && waitsFor(channelId)) void joinChannel(channelId);
	}, patience.ask));
}

let others: ReturnType<typeof setTimeout> | undefined;
/** Another tab sent them, and it may be closed by now. Once nobody waits for an answer any more, this one finds out what became of them. */
function lookAfterOthers(): void {
	clearTimeout(others);
	const left = [...get(kept).filter(isUndecided), ..._editsElsewhere()]
		.map((action) => (action.again ?? action.attemptedAt!) + PATIENT_RECEIPT_MS - Date.now()).filter((time) => time > 0);
	if (left.length) others = setTimeout(() => void readAll(false).then(() => {
		if (get(connected)) { void drainOutboundQueue(); _askAboutUnanswered(); }
	}).catch(notRead), Math.min(...left));
}

/** The rows of a room nobody knows the end of: they may stand in it already, or never have arrived. */
const openRows = (channelId: string): Message[] => (get(channelMessages)[channelId] ?? []).filter((row) =>
	isLocalRow(row) && (row.deliveryOutcome === 'unknown' || row.deliveryState === 'sending') &&
	!isUnderWay({ channelId, clientMessageId: row.clientMessageId }));

/** What became of a message is written down. Gives back how it stands on this device then; null when nothing of it is here. */
const written = async (channelId: string, clientMessageId: string, result: MessageSettlement, realm = groupMembership.realm()) =>
	await getWabiDB()?.settleMessageReceipt(channelId, clientMessageId, realm, result) ?? null;
const notWritten = (error: unknown): null => { console.warn('[queue] Could not record what became of a message', error); return null; };
function settle(channelId: string, clientMessageId: string | null | undefined, result: MessageSettlement): void {
	if (clientMessageId) void written(channelId, clientMessageId, result).catch(notWritten);
}
/** The server has it. Under which name is for the other tabs: one without a connection hears it from nobody else. */
const isThere = ({ id, timestamp }: Pick<Message, 'id' | 'timestamp'>): MessageSettlement => ({ status: 'synced', as: { messageId: id, timestamp } });

/** The message itself came from the server. That is an answer too. */
export function _messageArrived(channelId: string, message: Pick<Message, 'id' | 'timestamp' | 'clientMessageId'>): void {
	if (keptIn(channelId).some((action) => action.attemptedAt !== undefined && of(action).clientMessageId === message.clientMessageId)) {
		settle(channelId, message.clientMessageId, isThere(message));
	}
}

const lastPart = (address: unknown): string => String(address).split(/[?#]/, 1)[0].split('/').pop() ?? '';
const mediaOf = (message: Message): string => [...new Set([message.fileUrl, message.gifUrl, message.emojiUrl,
	...(message.files ?? []).map((file) => file.fileUrl)].filter(Boolean).map(lastPart))].sort().join('\n');
/** Whether the server's copy is what this row was sent as. An envelope exists only once. */
function isTheSame(stored: Message, row: Message): boolean {
	const envelope = wireTextOf(row);
	return stored.text === envelope && (isE2eeEnvelopeText(envelope) || mediaOf(stored) === mediaOf(row));
}

/** The rooms that came over the line that stands now. */
let arrivedOver: { sock: object | null; rooms: Set<string> } = { sock: null, rooms: new Set() };

/**
 * The latest messages of a room came from the server. What it has of ours arrived; the rest is put
 * back, and where nobody knows, it is decided now or shortly after. `before`: the rows that stood here.
 */
export function _roomArrived(channelId: string, stored: Message[], before: Message[] = []): void {
	const sock = getSocket();
	if (arrivedOver.sock !== sock) arrivedOver = { sock, rooms: new Set() };
	arrivedOver.rooms.add(channelId);
	for (const message of stored) _messageArrived(channelId, message);
	const arrived = new Set(stored.map((message) => message.clientMessageId).filter(Boolean));
	for (const action of keptIn(channelId)) if (!arrived.has(of(action).clientMessageId)) place(action);

	// After a restart the server has its messages, but not the names they were given here. Then the same
	// words, by the same person, at that time are the message. One that has a name here is another one, and
	// so is one from long after the last try.
	const named = new Set(before.filter((message) => isStoredRow(message) && message.clientMessageId).map((message) => message.id));
	const nameless = stored.filter((message) => !message.clientMessageId && !named.has(message.id) && isOwnMessage(message, get(currentUser)));
	const entries = new Map(keptIn(channelId).map((action) => [of(action).clientMessageId, action]));
	for (const row of openRows(channelId)) {
		const entry = entries.get(String(row.clientMessageId));
		const at = entry?.attemptedAt ?? row.timestamp;
		const last = (entry?.again ?? at) + SETTLED_MS;
		const found = nameless.findIndex((message) =>
			message.timestamp >= at - CLOCKS_MS && message.timestamp <= last + CLOCKS_MS && isTheSame(message, row));
		if (found >= 0) {
			const [{ id, timestamp }] = nameless.splice(found, 1);
			channelMessages.update((state) => inRuns(state, runsOf(channelId), (rows) => rows.some((message) => message.id === row.id)
				? rows.filter((message) => message.id !== row.id).map((message) => message.id === id
					? { ...keepE2eeRead(row, message), clientMessageId: row.clientMessageId } : message)
				: rows));
			settle(channelId, row.clientMessageId, isThere({ id, timestamp }));
		} else if (row.deliveryState === 'sending') {
			const giveUp = () => { if (getSocket() === sock) notConfirmed(channelId, row.clientMessageId); };
			if (Date.now() - at > SETTLED_MS) giveUp();
			else setTimeout(giveUp, patience.late);
		}
	}
}

/** It did not come. Its writer decides now: it may be on the server all the same. */
function notConfirmed(channelId: string, clientMessageId: string | null | undefined): void {
	if (!clientMessageId || isUnderWay({ channelId, clientMessageId })) return;
	if (goesAgain({ channelId, clientMessageId })) { void drainOutboundQueue(); return; }
	staysUnconfirmed(channelId, clientMessageId);
}
function staysUnconfirmed(channelId: string, clientMessageId: string): void {
	const open = openRows(channelId).some((row) => row.clientMessageId === clientMessageId && row.deliveryState === 'sending');
	const known = keptIn(channelId).some((action) => of(action).clientMessageId === clientMessageId);
	_updateOptimisticMessage(channelId, (message) => message.clientMessageId === clientMessageId && isLocalRow(message) && message.deliveryState === 'sending', NOBODY_KNOWS);
	void written(channelId, clientMessageId, { status: 'failed', error: UNCONFIRMED_MESSAGE, outcome: 'unknown', reason: 'unconfirmed' }).catch(notWritten)
		// Only its row knew of it. Of any other, `read` tells.
		.then((stands) => { if (open && !known && !stands) tellOf(channelId, clientMessageId, null); });
}

/** The messages of a room of which only the room can tell what became of them, by the names they have here. */
const unanswered = (channelId: string): string[] => [...new Set([
	...keptIn(channelId).filter(isUndecided).map((action) => of(action).clientMessageId),
	...openRows(channelId).filter((row) => row.deliveryState === 'sending').map((row) => String(row.clientMessageId))
])].filter((clientMessageId) => !goesAgain({ channelId, clientMessageId }));

/** It is not there any more, or does not open for this person, or it is live and they are not inside. So nobody finds out more. */
function noRoom(channelId: string): void {
	for (const clientMessageId of unanswered(channelId)) notConfirmed(channelId, clientMessageId);
	_editsWithoutRoom(channelId);
}

/** Signed in, and the list of rooms is here: find out about every message without an answer, and about every edit. Or only about those of one room. */
export function _askAboutUnanswered(only?: string): void {
	if (!groupMembership.ready()) return;
	const open = new Set(roomsOnScreen());
	const edited = new Set(_roomsWithEdits());
	for (const channelId of new Set([...get(kept).filter((action) => isUndecided(action) && !_goesAgain(action)).map((action) => of(action).channelId), ...edited])) {
		if (only !== undefined && channelId !== only) continue;
		if (atLiveDoor(channelId) || !get(channels).some((channel) => channel.id === channelId)) { noRoom(channelId); continue; }
		const isHere = arrivedOver.sock === getSocket() && arrivedOver.rooms.has(channelId);
		if (isHere) _roomArrived(channelId, (get(channelMessages)[channelId] ?? []).filter(isStoredRow));
		// One that somebody has open comes by itself. An edit needs what the server has now.
		if (isHere ? edited.has(channelId) : !open.has(channelId)) void joinChannel(channelId);
	}
}

// ---------------------------------------------------------------- open words, until the server says how their conversation stands (openWords.ts)

const openWordsWait = (channelId: string): boolean =>
	keptIn(channelId).some((action) => action.status === 'pending' && !isUnderWay(of(action)) && wayOf(channelId, of(action).text) === 'ask');

/** It has said it. */
function goOn(channelId: string): void {
	_editsGoOn(channelId);
	const here = keptIn(channelId).filter((action) => action.status === 'pending');
	if (here.length) void drainOutboundQueue();
	// Encrypted by now. What went out open before that never goes a second time, so its room is asked.
	if (here.some((action) => isUndecided(action) && wayOf(channelId, of(action).text) === 'seal')) _askAboutUnanswered(channelId);
}

/** This person is not in the conversation, or it is not there any more. Nothing of what waits for it goes out. */
function notInside(channelId: string): void {
	for (const action of keptIn(channelId)) {
		if (action.status !== 'pending' || isUnderWay(of(action))) continue;
		if (action.attemptedAt !== undefined) staysUnconfirmed(channelId, of(action).clientMessageId);
		else void getWabiDB()?.markFailed(action.id, sendRefusalText({ code: 'access_denied' }) ?? UNCONFIRMED_MESSAGE, false, 'access_denied')
			.catch((error) => console.warn('[queue] Could not record why a message stays here', error));
	}
	_editsWithoutRoom(channelId);
}

// ---------------------------------------------------------------- refused

/** Being put right just now: its row says that it is on its way, whatever the queue says of it. */
const mending = new Set<string>();
/** Sent again by the app itself. When that is refused too, its writer decides. */
const mended = new Set<string>();
/** One after the other in each room, so that they stay in the order they were written in. True when one waits again: then those after it do too. */
const turns = new Map<string, Promise<boolean>>();
/** What was written there later waits until this is through (wabidb/drain.ts). */
export const _putRightIn = (channelId: string): boolean => turns.has(channelId);

/**
 * A channel that this person never entered: written there, or forwarded into it, while there was no line.
 * Or a conversation whose encryption was turned on, or got new keys, since the words were prepared.
 */
const canPutRight = ({ channelId, clientMessageId, reason }: MessageFailure): boolean => !mended.has(clientMessageId) && (reason === 'e2ee_required' ||
	(reason === 'access_denied' && get(channels).some((channel) => channel.id === channelId && !isPrivateConversationType(channel.type))));

/**
 * The server did not take a message. So it is not there, and sending it once more doubles nothing. That is written
 * down before anything else: from then on no other tab sends it again by itself, and no page that is loaded after this one.
 */
export function _messageRefused(failure: MessageFailure): void {
	const { channelId, clientMessageId } = failure;
	const realm = groupMembership.realm();
	const wording = (reason?: string) => (reason !== failure.reason && sendRefusalText({ code: reason })) || failure.error;
	const refuse = (reason = failure.reason) => written(channelId, clientMessageId, { status: 'failed', error: wording(reason), outcome: 'rejected', reason }, realm);
	const itsRow = (message: Message) => message.clientMessageId === clientMessageId && isOwnMessage(message, get(currentUser)) && Boolean(message.deliveryState);
	const paint = (patch: Partial<Message>) => _updateOptimisticMessage(channelId, itsRow, patch);
	const stays = (reason = failure.reason) => {
		const open = get(channelMessages)[channelId]?.some(itsRow);
		paint({ deliveryState: 'failed', deliveryError: wording(reason), deliveryOutcome: 'rejected' });
		void refuse(reason).catch(notWritten).then((stands) => {
			// It went once more from another tab meanwhile, so it may be there.
			if (stands === 'unknown') paint(NOBODY_KNOWS);
			if (stands || open) tellOf(channelId, clientMessageId, stands === 'unknown' ? null : inWords(reason, wording(reason)));
		});
	};
	if (!canPutRight(failure)) return stays();
	mending.add(clientMessageId);
	const noted = refuse();
	const turn: Promise<boolean> = Promise.allSettled([noted, turns.get(channelId)]).then(async ([, before]): Promise<End> => {
		// Where that cannot be written down, or another tab has sent it once more, a new one could stand there beside it.
		if (await noted === 'unknown' || getWabiDB()?.diskIsBehind(clientMessageId)) return { stays: failure.reason };
		return putRight(failure, before.status === 'fulfilled' && before.value === true);
	}).catch((error): End => {
		console.warn('[unsent] Could not put a message right', error);
		return { stays: failure.reason };
	}).then((end) => {
		mending.delete(clientMessageId);
		if (end.stays) stays(end.stays);
		else if (end.waits) paint(WAITS);
		if (turns.get(channelId) === turn) {
			turns.delete(channelId);
			void drainOutboundQueue();
		}
		return end.waits ?? false;
	});
	turns.set(channelId, turn);
}

/** How it ended: with neither of these it is on its way again. `stays`: why. */
type End = { waits?: boolean; stays?: string };
/** `behind`: one that was written there before it waits again. */
async function putRight({ channelId, clientMessageId, reason = 'refused' }: MessageFailure, behind: boolean): Promise<End> {
	const sock = getSocket();
	const sameSession = _sameSession();
	const realm = groupMembership.realm();
	const action = realm === null ? undefined : (await getWabiDB()?.listQueue() ?? [])
		.find((one) => isAccountOwned(one, realm) && of(one).channelId === channelId && of(one).clientMessageId === clientMessageId);
	const shown = get(channelMessages)[channelId]?.find((message) => message.clientMessageId === clientMessageId);
	// Right after the page was loaded its envelope can still be closed in the room.
	const row = (shown && canBeRead(shown) ? shown : action && await unsentRow(action)) ?? shown;
	if (!row) return { stays: reason };
	const wire = wireTextOf(row);
	const sealed = isE2eeEnvelopeText(wire);
	const lineWent = () => getSocket() !== sock || !get(connected);
	/** It waits in its old place, and all of this starts anew after that. Not where nothing may wait. */
	const waitsAgain = async (): Promise<boolean> => {
		if (!action || (await _howKept(channelId)).notLater || !sameSession()) return false;
		await getWabiDB()?.releaseMessage(action.id);
		return true;
	};
	if (behind && await waitsAgain()) return { waits: true };
	const group = groupMembership.tracks(channelId) ? action?.authority?.membershipRevision ?? sealedForGroup(wire) : undefined;
	// Nobody knows for whom it was written. Then only its writer can send it again.
	if (group === undefined && groupMembership.tracks(channelId)) return { stays: reason };
	if (reason === 'access_denied') {
		try { await ensureChannelMembership(channelId); }
		catch (error) { return lineWent() && await waitsAgain() ? { waits: true } : { stays: lineFailed(error) ? 'no_answer' : reason }; }
	} else if (!sealed) forgetReadable(channelId);
	if (!sameSession()) return { stays: reason };
	if (lineWent() && await waitsAgain()) return { waits: true };
	const result = await sendAgain(channelId, row, { group });
	if (result?.ok === false) {
		if (result.reason === 'elsewhere') return {};
		if (result.reason === 'files_stay') return { stays: 'e2ee_attachment_invalid' };
		if (result.reason === 'group_changed') return { stays: 'group_changed' };
		if (result.reason === 'live') return { stays: 'live_no_files' };
	} else if (result) return {};
	// The line went in the middle of it, or nobody said how the conversation stands.
	return (lineWent() || wayOf(channelId, wire) === 'ask') && await waitsAgain() ? { waits: true } : { stays: reason };
}

/** Open words that waited here while the conversation was encrypted: they are sealed before they go. */
export function _sealFirst({ channelId, clientMessageId }: MessagePayload): void {
	_messageRefused({ channelId, clientMessageId, outcome: 'rejected', reason: 'e2ee_required', error: sendRefusalText({ code: 'e2ee_required' }) ?? UNCONFIRMED_MESSAGE });
}

// ---------------------------------------------------------------- telling, and what its writer can do

/** Shown to whoever does not see the message itself. Set by the app shell, which knows names and places. */
let tell: (channelId: string, clientMessageId: string, reason: string | null) => void = () => {};
export function whenNotSent(say: typeof tell): void { tell = say; }
const inWords = (code: string | undefined, error = ''): string => refusalReason({ code }) ?? error.replace(/^Not sent: /, '');
/** Told once, by the name of the message. */
const toldOf = new Set<string>();
/** `reason`: null when nobody knows whether it arrived. */
function tellOf(channelId: string, clientMessageId: string, reason: string | null): void {
	if (toldOf.has(clientMessageId)) return;
	toldOf.add(clientMessageId);
	tell(channelId, clientMessageId, reason);
}

/** Being sent once more: a second press does nothing, and the old try is not put back. */
const goingAgain = new Set<string>();

/** False for a sealed one that this device cannot open: what its row says then is not what was written. */
export const canBeRead = (row: Message): boolean => sealedBesideWords(row) !== null;

/** The new row goes where the old one stands: something can have been written after it. */
function takesItsPlace(channelId: string, id: string, clientMessageId: string): void {
	channelMessages.update((state) => inRuns(state, runsOf(channelId), (rows) => {
		const next = rows.find((message) => message.clientMessageId === clientMessageId);
		return next && rows.some((message) => message.id === id)
			? rows.filter((message) => message !== next).map((message) => (message.id === id ? next : message)) : rows;
	}));
}

/**
 * Send it once more, as a new message at the end of the room. When that fails it stays as it was. Null: nothing to do.
 * Until it is known how it can go it says that it is on its way: nobody can take it back in the middle of that.
 * `elsewhere`: another window is sending it just now, or has done so.
 */
export async function sendAgain(channelId: string, row: Message, byItself?: { group?: string }): Promise<SendMessageResult | { ok: false; reason: 'elsewhere'; told?: boolean } | null> {
	const old = String(row.clientMessageId ?? row.id);
	if (goingAgain.has(old) || !canBeRead(row)) return null;
	goingAgain.add(old);
	const { deliveryState, deliveryOutcome, deliveryError } = row;
	const paint = (state: Partial<Message>) => { if (!byItself) _updateOptimisticMessage(channelId, (message) => message.id === row.id, state); };
	paint(ON_ITS_WAY);
	let result: SendMessageResult | null = null;
	// What was sealed is never sent open. Files that went up before the conversation was encrypted lie open: those are attached anew.
	const sealed = isE2eeEnvelopeText(wireTextOf(row));
	const db = getWabiDB();
	let claimed = false;
	try {
		// Where the disk cannot say who does it, it goes all the same.
		if (db && keptIn(channelId).some((action) => of(action).clientMessageId === old)) {
			claimed = await db.claimAnew(old).catch((error) => { console.warn('[queue] Could not write down that a message is sent anew', error); return true; });
			if (!claimed) return { ok: false, reason: 'elsewhere' };
		}
		result = await sendMessage(channelId, row.text, row.type as MessageType, sealedFields(row as unknown as Record<string, unknown>), { filesFromElsewhere: !sealed, sealed, byItself });
	} finally {
		if (!result?.ok) {
			goingAgain.delete(old);
			paint({ deliveryState, deliveryOutcome, deliveryError });
			if (claimed) await db!.releaseAnew(old).catch((error) => console.warn('[queue] Could not write down that a message stays', error));
		}
	}
	if (!result.ok) return result;
	// Before anything else is waited for: the server can answer at once.
	_wentAs(old, result.clientMessageId);
	if (byItself) {
		mended.add(result.clientMessageId);
		takesItsPlace(channelId, String(row.id), result.clientMessageId);
	}
	_removeOptimisticMessage(channelId, String(row.id));
	if (!await getWabiDB()?.takeMessage(channelId, old).catch(() => null)) goingAgain.delete(old);
	return result;
}

/**
 * Take it out of the room and off this device. Returns the way back, or null when it is just being
 * sent and cannot be held any more. Undefined when it is not here any more: somebody has taken it already.
 * Fails when this device cannot get at it. Then everything stays as it was.
 */
export async function takeUnsent(channelId: string, row: Message): Promise<null | undefined | (() => void)> {
	const clientMessageId = String(row.clientMessageId ?? row.id);
	if (isUnderWay({ channelId, clientMessageId })) return null;
	const onlyWaiting = row.deliveryState === 'queued';
	const taken = await getWabiDB()?.takeMessage(channelId, clientMessageId, { onlyWaiting }) ?? null;
	if (!taken && !findRow(get(channelMessages), channelId, String(row.id))) return undefined;
	if (onlyWaiting && !taken) return null;
	_removeOptimisticMessage(channelId, String(row.id));
	return () => {
		if (taken) void getWabiDB()?.putBack(taken).catch((error) => console.warn('[queue] Could not put a message back', error));
		else channelMessages.update((state) => inRuns(state, runsOf(channelId), (rows) => rows.some((message) => message.id === row.id) ? rows : [...rows, row]));
	};
}
