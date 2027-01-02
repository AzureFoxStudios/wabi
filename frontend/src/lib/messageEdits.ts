/**
 * Corrections of messages, until the server has them. A corrected message shows the new words at once, but
 * they count as saved only when the server says so, or when the message comes from there with them. Until
 * then the queue on this device holds them too (wabidb/queue), so they outlive the page.
 *
 * After a lost connection an edit goes out when its room is here again, never before: the room tells
 * whether the last try arrived and whether the message was changed on another device since. An edit that is
 * not taken stays beside its message, with the reason, until its writer has dealt with it.
 */
import { get, writable, type Readable } from 'svelte/store';
import type { MessageType } from '../../../packages/wabi-protocol/src/generated/MessageType';
import type { Message } from './socket-types';
import type { EditPayload, QueuedAction } from './wabidb/types';
import { getWabiDB } from './wabidb';
import { groupQueueDecision, queueRejectionCode } from './wabidb/queue/groupPolicy';
import { connected, getSocket } from './socketConnection';
import { joinChannel } from './channelStore';
import { groupMembership } from './groupAccess';
import { currentUser } from './presenceStore';
import { findRow, runsOf } from './historyRuns';
import { isOwnMessage } from './messageDelivery';
import { plainUploadText } from './fileLinks/uploadLinks';
import { encryptMessageForChannel, forgetReadable, knownReadable, prepareIncomingE2eeMessage } from './e2ee';
import { askAbout, wayOf } from './openWords';
import { E2EE_OBSERVED, E2EE_READ, isE2eeEnvelopeText, isE2eeObserved, keepE2eeRead, sealedBesideWords, wireTextOf } from './e2eeEnvelope';
import { E2eeElsewhereError, E2eeUnansweredError, encryptionFailureText } from './e2eeSendFailure';
import { editRefusalText, refusalReason } from './limitRefusal';
import { editBreaksPoll, votedOn } from './polls/block';
import { showToast } from './toast';
import { _ } from './i18n';
import {
	channelMessages, isUnsentRow, _howKept, _plainOutgoing, _sameSession, _shouldAttemptE2ee, _updateOptimisticMessage
} from './messageStore';

/** On a connection that stands, in milliseconds: when the row says that its edit is on the way, and when the room is asked what became of it. */
export const editPatience = { say: 2_000, ask: 15_000 };
/** The longest message the server takes (message_content.rs). A longer one is refused here, while its words still stand in the field. */
const MOST_CHARACTERS = 20_000;

interface Edit extends EditPayload {
	/** The words as they were written. Null for sealed ones that this device has not opened yet. */
	words: string | null;
	/** What the row shows for it, and what it showed of the server's version. */
	shown: Partial<Message>;
	before?: Partial<Message>;
	/** Who had reacted to it, when the server showed it last. Its row can be in no view here. */
	reactions?: Message['reactions'];
	/** What is sealed is opened before it goes to a message with votes (`openBoth`). `done` also when this device could not. */
	opening?: 'now' | 'done';
	/** What the server may have had when it was written, as it goes over the wire: an earlier edit too, if that was not answered yet. */
	was?: string[];
	/** For the group it was written in, see groupPolicy.ts. */
	authority: QueuedAction['authority'];
	/** The connection it went out over last, and what that one has not answered yet, an earlier edit of the message too. */
	over: object | null;
	unanswered: string[];
	/** No answer for a while: the row says so. After a long while the room was asked, and then it went out once more. */
	slow: boolean;
	asked: boolean;
	again: boolean;
	/** It is just being sealed: the server refused it for its encryption, or its open words must not go there any more. */
	sealing: boolean;
	/** The connection over which it could go out, but nobody has said yet whether open words still may (openWords.ts). */
	ready: object | null;
	/** Its message is further back than what comes of a room, so it is looked up alone: over which connection, and the name of that question until there is an answer. */
	look?: { over: object; asked: string | null };
	/** It went out once, or nobody knows. Then the server may have its words. */
	left: boolean;
	/** The queue holds it. */
	kept: boolean;
	timer?: ReturnType<typeof setTimeout>;
}

/** An edit the server did not take. */
export interface RefusedEdit extends EditPayload {
	/** Null when this device cannot open them. */
	words: string | null;
	reason: string;
	/** What `reason` says, whatever the language. */
	answer: Answer;
	/** There is no message any more that it could stand beside. */
	gone: boolean;
	/** The queue holds it. */
	kept: boolean;
}

const underWay = new Map<string, Edit>();
const refused = writable<Record<string, RefusedEdit>>({});
/** What was not taken, by the id of its message. */
export const refusedEdits: Readable<Record<string, RefusedEdit>> = { subscribe: refused.subscribe };

/** The connection that can carry something now. */
function line(): NonNullable<ReturnType<typeof getSocket>> | null {
	const sock = getSocket();
	return sock && get(connected) && sock.connected !== false ? sock : null;
}
const warn = (error: unknown) => console.warn('[edit] Could not write down what became of an edit', error);
const payloadOf = ({ channelId, messageId, newText }: EditPayload): EditPayload => ({ channelId, messageId, newText });

// ---------------------------------------------------------------- what its row shows

/** All that an edit changes in a row. */
const standing = (row: Message): Partial<Message> => {
	const { text, isEdited, entities, encrypted, e2ee, e2eeVerified, e2eeEpoch, e2eeUnreadable } = row as Message & Record<string, any>;
	return {
		text, isEdited, entities, encrypted, e2ee, e2eeVerified, e2eeEpoch, e2eeUnreadable,
		[E2EE_OBSERVED]: (row as any)[E2EE_OBSERVED], [E2EE_READ]: (row as any)[E2EE_READ]
	} as Partial<Message>;
};
const NOTHING_UNDER_WAY = { deliveryState: undefined, deliveryOutcome: undefined, deliveryError: undefined } satisfies Partial<Message>;

const paint = ({ channelId, messageId }: EditPayload, patch: Partial<Message>): void =>
	_updateOptimisticMessage(channelId, (message) => message.id === messageId, patch);

function show(edit: Edit): void {
	const sock = line();
	const deliveryState = !sock ? 'queued' : edit.over === sock && !edit.slow ? undefined : 'sending';
	paint(edit, { ...edit.shown, ...NOTHING_UNDER_WAY, deliveryState });
}

/** The connection came or went. */
export function _repaintEdits(): void { for (const edit of underWay.values()) show(edit); }

// ---------------------------------------------------------------- on its way

function begin(next: Pick<Edit, 'channelId' | 'messageId' | 'newText' | 'words' | 'shown'>, group: string | undefined, more: Partial<Edit> = {}): Edit {
	const earlier = underWay.get(next.messageId);
	clearTimeout(earlier?.timer);
	const row = findRow(get(channelMessages), next.channelId, next.messageId);
	const realm = groupMembership.realm();
	const edit: Edit = {
		authority: realm ? { realm, membershipRevision: group } : undefined,
		// A second edit before the first is answered: the server still has what it had, or the words of the first.
		was: earlier ? earlier.was && (earlier.left && !earlier.sealing ? [...earlier.was, earlier.newText] : earlier.was) : row && [wireTextOf(row)],
		before: earlier?.before ?? (row && standing(row)),
		reactions: earlier?.reactions,
		over: earlier?.over ?? null,
		unanswered: earlier?.unanswered ?? [],
		slow: false, asked: false, again: false, sealing: false, ready: null, left: false, kept: false,
		...next, ...more
	};
	underWay.set(edit.messageId, edit);
	return edit;
}
const isCurrent = (edit: Edit): boolean => underWay.get(edit.messageId) === edit;
function end(edit: Edit): void {
	clearTimeout(edit.timer);
	if (isCurrent(edit)) underWay.delete(edit.messageId);
}

/** A message as the server has it, as far as this device knows. Its row can show words of ours already. */
function onServer(channelId: string, messageId: string): Pick<Message, 'text' | 'reactions'> | undefined {
	const edit = underWay.get(messageId);
	const row = findRow(get(channelMessages), channelId, messageId);
	const there = edit?.before ?? row;
	return there && { text: there.text ?? '', reactions: { ...edit?.reactions, ...row?.reactions } };
}

/** It goes out now, unless somebody has voted while it waited. Sealed first, where the conversation is encrypted by now, and not before the server has said how that stands. */
function leave(edit: Edit, sock: NonNullable<ReturnType<typeof line>>): void {
	const there = onServer(edit.channelId, edit.messageId);
	if (votedOn(there?.reactions) && edit.opening !== 'done' && (edit.words === null || isE2eeEnvelopeText(there!.text))) {
		if (!edit.opening) void openBoth(edit).then(() => {
			edit.opening = 'done';
			if (isCurrent(edit) && line() === sock) leave(edit, sock);
		});
		edit.opening = 'now';
		return show(edit);
	}
	const stop = editBreaksPoll(there, edit.words ?? '');
	if (stop) return refuse(edit, { code: `poll_${stop}` });
	const way = wayOf(edit.channelId, edit.newText);
	edit.ready = way === 'ask' ? sock : null;
	if (way === 'go') return send(edit, sock);
	if (way === 'seal' && !sealAnew(edit)) return refuse(edit, { code: 'e2ee_required' });
	show(edit);
	if (way === 'ask') void askAbout(edit.channelId);
}
/** It has said it. Somebody can have joined the group meanwhile. */
export function _editsGoOn(channelId: string): void {
	const sock = line();
	for (const edit of [...underWay.values()]) {
		if (!sock || edit.ready !== sock || edit.channelId !== channelId) continue;
		const { decision, code } = forItsGroup(edit);
		if (decision === 'reject') refuse(edit, { code });
		else if (decision === 'send') leave(edit, sock);
	}
}
/** Whether it may go to the people who are there now (groupPolicy.ts), and if not, why. */
function forItsGroup(edit: Edit): { decision: 'send' | 'defer' | 'reject'; code?: string } {
	const action = { type: 'edit-message', payload: payloadOf(edit), authority: edit.authority } as QueuedAction;
	return { decision: edit.authority ? groupQueueDecision(action, groupMembership) : 'send', code: queueRejectionCode(action, groupMembership) };
}
export const _openEditsWait = (channelId: string): boolean =>
	[...underWay.values()].some((edit) => edit.channelId === channelId && edit.ready !== null && edit.ready === getSocket());

function send(edit: Edit, sock: NonNullable<ReturnType<typeof line>>): void {
	if (edit.over !== sock) { edit.over = sock; edit.unanswered = []; edit.again = false; }
	edit.slow = edit.asked = false;
	edit.left = true;
	edit.unanswered.push(edit.newText);
	sock.emit('edit-message', payloadOf(edit));
	show(edit);
	const after = (ms: number, then: () => void) => {
		clearTimeout(edit.timer);
		edit.timer = setTimeout(() => { if (isCurrent(edit) && line() === sock) then(); }, ms);
	};
	after(editPatience.say, () => {
		edit.slow = true;
		show(edit);
		after(editPatience.ask, () => askTheRoom(edit));
	});
}

/** No answer, or one that decides nothing. The room says what it has. */
function askTheRoom(edit: Edit): void {
	edit.asked = true;
	void joinChannel(edit.channelId);
}

function saved(edit: Edit): void {
	end(edit);
	sealedAnew.delete(edit.messageId);
	paint(edit, NOTHING_UNDER_WAY);
	void getWabiDB()?.settleEdit(payloadOf(edit)).catch(warn);
}

type Answer = { code?: unknown; until?: unknown; error?: string };
const why = (answer: Answer): string => refusalReason(answer) ?? answer.error?.trim() ?? '';
/** Wabi speaks another language now. */
export const _editsInOtherWords = (): void => refused.update((all) =>
	Object.fromEntries(Object.entries(all).map(([messageId, edit]) => [messageId, { ...edit, reason: why(edit.answer) }])));
/** `known`: the queue has it already, maybe from another tab, and its writer was told there. */
function refuse(edit: Edit, answer: Answer, known = false): void {
	end(edit);
	sealedAnew.delete(edit.messageId);
	if (edit.before) paint(edit, { ...edit.before, ...NOTHING_UNDER_WAY });
	const reason = why(answer);
	put({ ...payloadOf(edit), words: edit.words, reason, answer, gone: answer.code === 'message_gone', kept: known || edit.kept });
	if (known) return;
	void getWabiDB()?.settleEdit(payloadOf(edit), { error: reason, reason: typeof answer.code === 'string' ? answer.code : undefined }).catch(warn);
	tell(get(refused)[edit.messageId]);
}

function put(edit: RefusedEdit): void {
	refused.update((all) => ({ ...all, [edit.messageId]: edit }));
	if (edit.words !== null) return;
	void wordsIn(edit).then((words) => {
		if (words !== null) refused.update((all) => all[edit.messageId]?.newText === edit.newText ? { ...all, [edit.messageId]: { ...all[edit.messageId], words } } : all);
	});
}
/** A sealed message of this account with its words. Null when this device cannot open it. */
async function openOwn(channelId: string, messageId: string, envelope: string): Promise<Message | null> {
	const account = JSON.parse(groupMembership.realm() ?? '[]')[1];
	const opened = await prepareIncomingE2eeMessage(channelId, { id: messageId, userId: `user-${account}`, text: envelope } as Message).catch(() => null);
	return opened && sealedBesideWords(opened) ? opened : null;
}
/** What a sealed edit says. */
const wordsIn = async ({ channelId, messageId, newText }: EditPayload): Promise<string | null> => (await openOwn(channelId, messageId, newText))?.text ?? null;
/** What a sealed edit says, and the message it is for: of both this device can have only the envelope. */
async function openBoth(edit: Edit): Promise<void> {
	edit.words ??= await wordsIn(edit);
	const envelope = edit.before?.text;
	const opened = isE2eeEnvelopeText(envelope) && await openOwn(edit.channelId, edit.messageId, envelope);
	if (opened && edit.before?.text === envelope) edit.before = standing(opened);
}

/** Its writer has dealt with it, or wrote a new one. Returns the way back, for whoever did not mean that. */
export function forgetRefusedEdit(messageId: string): () => void {
	const edit = get(refused)[messageId];
	if (!edit) return () => {};
	drop(messageId);
	const db = getWabiDB();
	const taken: Promise<QueuedAction | null> = db ? db.settleEdit(payloadOf(edit)).catch((error) => { warn(error); return null; }) : Promise.resolve(null);
	return () => {
		// A newer one has taken its place.
		if (get(refused)[messageId] || underWay.has(messageId)) return;
		const back = { ...edit, kept: false };
		put(back);
		void taken.then(async (entry) => {
			if (!entry) return;
			await db!.putBack(entry);
			refused.update((all) => all[messageId]?.newText === back.newText ? { ...all, [messageId]: { ...all[messageId], kept: true } } : all);
		}).catch(warn);
	};
}
const drop = (messageId: string): void => refused.update(({ [messageId]: _gone, ...rest }) => rest);

/** Said by the app shell, which knows names and places. */
let tell: (edit: RefusedEdit) => void = () => {};
export function whenEditRefused(say: typeof tell): void { tell = say; }

// ---------------------------------------------------------------- writing one

/** A message that goes out once more has another name from then on. */
const wentAs = new Map<string, string>();
export const _wentAs = (before: string, now: string): void => void wentAs.set(before, now);
/** The id a message has now. It may have got another one after it was opened for editing. */
export function _presentId(channelId: string, messageId: string): string {
	for (let now: string | undefined; (now = wentAs.get(messageId)); ) messageId = now;
	if (!isUnsentRow({ id: messageId })) return messageId;
	const state = get(channelMessages);
	return runsOf(channelId).flatMap((key) => state[key] ?? [])
		.find((row) => row.clientMessageId === messageId && isOwnMessage(row, get(currentUser)))?.id ?? messageId;
}

/**
 * True once the new words are on their way or wait for the connection. False when nothing changed; the person has
 * been told why. Nobody is told of one that goes out once more `byItself`. That one goes only to the people it was
 * written for (`group`: the membership revision of that moment), and only while its writer has not written another.
 */
export async function editMessage(channelId: string, messageId: string, newText: string, byItself?: { group?: string; still: () => boolean }): Promise<boolean> {
	const no = (words: string | null) => {
		if (!byItself) showToast(words ?? get(_)('delivery.edit_offline'), 'error');
		return false;
	};
	messageId = _presentId(channelId, messageId);
	if (isUnsentRow({ id: messageId })) {
		const row = findRow(get(channelMessages), channelId, messageId);
		if (row?.deliveryState !== 'failed') return no(get(_)('delivery.edit_too_early'));
		return no(get(_)('delivery.edit_not_saved', { values: { reason: row.deliveryOutcome === 'unknown' ? get(_)('delivery.unconfirmed') : row.deliveryError ?? '' } }));
	}
	newText = plainUploadText(newText);
	if (newText.length > MOST_CHARACTERS && [...newText].length > MOST_CHARACTERS) return no(editRefusalText({ code: 'message_too_long' }));
	const sameSession = _sameSession();
	/** The people it is written for, as they are now. */
	const group = byItself?.group ?? (groupMembership.tracks(channelId) ? groupMembership.revision(channelId) ?? undefined : undefined);

	let edit: Pick<Edit, 'channelId' | 'messageId' | 'newText' | 'words' | 'shown'> = {
		// Marked places are positions in the old words.
		channelId, messageId, newText, words: newText, shown: { text: newText, isEdited: true, entities: undefined }
	};
	const db = getWabiDB();
	/** Nobody said in time how the conversation stands. So it stays here until somebody does, as it would without a connection. */
	let waits = false;
	let atFirst: Awaited<ReturnType<typeof _howKept>> | undefined;
	if (await _shouldAttemptE2ee(channelId)) {
		const row = findRow(get(channelMessages), channelId, messageId);
		const { notLater } = atFirst = await _howKept(channelId);
		// Then that is the reason, as in `sendMessage`.
		if (notLater && !byItself && !line()) return no(editRefusalText({ code: notLater }));
		const canWait = Boolean(db) && !byItself && !isE2eeObserved(row) && !notLater;
		try {
			const beside = sealedBesideWords(row);
			if (!beside) return no(get(_)('delivery.edit_not_open'));
			const options = _plainOutgoing(beside.options, true);
			const sealed = await encryptMessageForChannel(channelId, newText, beside.type as MessageType, options, canWait);
			if (sealed) {
				if (byItself?.group !== undefined && sealed.membershipRevision !== byItself.group) return no(null);
				// It marks the row (privacy/contentEgress.ts), also one from before the encryption: the new
				// words must not reach previews or embeds before the server has the edit.
				const marks = { encrypted: true, e2ee: true, e2eeVerified: true, e2eeEpoch: sealed.epoch, e2eeUnreadable: undefined };
				const read = { envelope: sealed.wireText, fields: { ...options, type: beside.type, text: newText, ...marks } };
				edit = { ...edit, newText: sealed.wireText, shown: { ...edit.shown, ...marks, [E2EE_OBSERVED]: true, [E2EE_READ]: read } as Partial<Message> };
			} else if (isE2eeObserved(row)) throw new Error('A sealed message is never replaced by readable words.');
		} catch (error) {
			if (error instanceof E2eeElsewhereError) return false; // as in `sendMessage`
			waits = canWait && error instanceof E2eeUnansweredError && knownReadable(channelId);
			if (!waits) {
				console.warn('[e2ee] edit not encrypted:', error);
				return no(encryptionFailureText(error, 'edit'));
			}
		}
	}
	const last = underWay.get(messageId);
	if (last && isE2eeEnvelopeText(last.before?.text)) await openBoth(last);
	const { notLater, meanwhile } = await _howKept(channelId, atFirst);
	if (!sameSession() || !groupMembership.acceptsContent(channelId)) return no(null);
	if (byItself && !byItself.still()) return false;
	const earlier = underWay.get(messageId);
	// Only now: somebody can have voted while it was being sealed.
	const stop = editBreaksPoll(onServer(channelId, messageId), newText);
	if (stop) {
		const answer = { code: `poll_${stop}` };
		if (byItself && earlier) refuse(earlier, answer);
		return no(refusalReason(answer));
	}

	const sock = line();
	// Also while nobody has said over the connection that stands now that it may go there as it is.
	const stays = !sock || waits || wayOf(channelId, edit.newText) !== 'go';
	if (stays) {
		if (!db) return no(null);
		if (sock && notLater) return no(encryptionFailureText(new E2eeUnansweredError(null), 'edit'));
		if (notLater || !groupMembership.realm()) return no(editRefusalText({ code: notLater ?? 'needs_account' }));
	}
	const refusedBefore = get(refused)[messageId]?.answer;
	const now = begin(edit, group);
	const goes = !stays;
	/** On its way it is written down only where that is known to be right, as in `sendMessage`. */
	const held = !goes || meanwhile === 'disk' ? undefined : notLater ? 'ever' : 'on its way';
	const written = db?.keepEdit(payloadOf(now), now.was, goes, group, held).then(() => { now.kept = groupMembership.realm() !== null; });
	if (!stays) {
		send(now, sock);
		void written?.catch(warn);
	} else {
		if (sock) leave(now, sock);
		else show(now);
		try { await written; }
		catch (error) {
			console.warn('[queue] Could not keep an edit for later:', error);
			if (!now.left) {
				if (isCurrent(now)) {
					end(now);
					if (earlier) goesOn(earlier);
					else if (now.before) paint(now, { ...now.before, ...NOTHING_UNDER_WAY });
				}
				return no(editRefusalText({ code: 'not_kept' }));
			}
			// It went out meanwhile. Then it is held like any other on its way, and the one before it must not stay behind on the disk.
			if (isCurrent(now)) void db?.keepEdit(payloadOf(now), now.was, true, group, held).catch(warn);
		}
	}
	// In the queue the new one has taken its place. Unless that one was refused already, while it was being written down.
	if (get(refused)[messageId]?.answer === refusedBefore) drop(messageId);
	return true;
}

/** The one written after it could not be kept, so this one counts again. The queue still holds it. */
function goesOn(edit: Edit): void {
	underWay.set(edit.messageId, edit);
	if (edit.sealing) { edit.sealing = false; sealedAnew.delete(edit.messageId); }
	show(edit);
	// It can have had its answer meanwhile, or it still waits for one.
	if (line()) askTheRoom(edit);
}

// ---------------------------------------------------------------- the server's side

/** The server changed this message. True when an edit of ours is still on its way behind that: the row goes on showing our words. */
export function _messageEdited(messageId: string, newText: string): boolean {
	if (get(refused)[messageId]?.newText === newText) forgetRefusedEdit(messageId);
	const edit = underWay.get(messageId);
	if (!edit) return false;
	const answered = edit.unanswered.indexOf(newText);
	edit.unanswered.splice(0, answered + 1);
	if (edit.newText === newText) { saved(edit); return false; }
	edit.before = { ...edit.before, text: newText, isEdited: true, entities: undefined };
	// It has not gone out over this connection, or is just being sealed anew. So these words, from another device, are newer.
	if ((edit.over === null || edit.over !== line() || edit.sealing) && edit.was && !edit.was.includes(newText)) {
		refuse(edit, { code: 'edited_elsewhere' });
		return false;
	}
	return true;
}

/** The server did not take an edit. False when it is none of ours. */
export function _editRefused({ messageId, channelId, ...answer }: Answer & { messageId?: string; channelId?: string }): boolean {
	// Without a message it means the whole room: this account may not be in it.
	if (!messageId) {
		const all = [...underWay.values()].filter((edit) => edit.channelId === channelId && edit.over === getSocket());
		for (const edit of all) refuse(edit, { code: 'access_denied' });
		return all.length > 0;
	}
	const edit = underWay.get(messageId);
	if (!edit) return messageId in get(refused);
	edit.unanswered.shift();
	// This was an earlier one. The newest has an answer of its own.
	if (edit.unanswered.length) return true;
	const code = answer.code ?? codeOf(answer.error);
	// Changed, but the server could not write everything down that belongs to it.
	if (code === 'safety_flag_unconfirmed') askTheRoom(edit);
	else if (code !== 'e2ee_required' || !sealAnew(edit)) refuse(edit, { ...answer, code });
	return true;
}
/** Messages whose edit was sealed anew by the app itself. When that is refused too, its writer decides. */
const sealedAnew = new Set<string>();
/** The conversation is encrypted since, or its keys changed. The edit goes out once more, sealed for how things stand now. */
function sealAnew(edit: Edit): boolean {
	const { channelId, messageId, authority } = edit;
	if (sealedAnew.has(messageId)) return false;
	sealedAnew.add(messageId);
	edit.sealing = true;
	const sock = line();
	if (!isE2eeEnvelopeText(edit.newText)) forgetReadable(channelId);
	const group = groupMembership.tracks(channelId) ? authority?.membershipRevision ?? '' : undefined;
	const still = () => isCurrent(edit);
	void (async () => {
		// Of one from before the page was loaded this device has only the envelope.
		edit.words ??= await wordsIn(edit);
		const goes = edit.words !== null && still() && await editMessage(channelId, messageId, edit.words, { group, still });
		if (goes || !still()) return;
		const now = line();
		if (now === sock && wayOf(channelId, edit.newText) !== 'ask') return refuse(edit, { code: 'e2ee_required' });
		// The line went in the middle of it, or nobody said how the conversation stands: all of this starts anew after that.
		edit.sealing = false;
		sealedAnew.delete(messageId);
		if (now && now === sock) return leave(edit, now);
		show(edit);
		// What the room has now decides whether it still goes. That may have come while this was at work.
		if (now) void joinChannel(channelId);
	})();
	return true;
}
/** The server has no code for these. */
const codeOf = (error = ''): string | undefined =>
	/^message not found/i.test(error) ? 'message_gone' : /encrypt|e2ee/i.test(error) ? 'e2ee_required' : undefined;

/** Messages of a room came from the server, its `latest` or older ones. That tells what it has. */
export function _roomOfEdits(channelId: string, stored: Message[], latest: boolean): void {
	for (const edit of [...underWay.values()]) {
		if (edit.channelId !== channelId) continue;
		const there = stored.find((message) => message.id === edit.messageId);
		if (there || latest) decide(edit, there);
	}
}

/** What becomes of an edit, now that the server has said something. `there`: its message as the server has it. Without that it is too old to be among the latest. */
function decide(edit: Edit, there?: Message): void {
	const sock = line();
	if (there && wireTextOf(there) === edit.newText) return saved(edit);
	if (there) {
		edit.before = standing(keepE2eeRead(edit.before, there));
		edit.reactions = there.reactions;
	}
	if (edit.sealing) return;
	if (!sock) return show(edit);
	if (edit.over === sock) {
		// It went out over this connection. The room can be older than that, unless it was asked after a long wait.
		if (!edit.asked) show(edit);
		else if (there || edit.again) refuse(edit, { code: 'no_answer' });
		// This device is in the room now, and hears the answer to another try.
		else { edit.again = true; leave(edit, sock); }
		return;
	}
	const { decision, code } = forItsGroup(edit);
	if (decision === 'reject') refuse(edit, { code });
	else if (there && edit.was && !edit.was.includes(wireTextOf(there))) refuse(edit, { code: 'edited_elsewhere' });
	else if (decision !== 'send') show(edit);
	else if (there || !edit.was) leave(edit, sock);
	else if (edit.look?.over !== sock) lookFor(edit, sock);
	else if (edit.look.asked) show(edit);
	else leave(edit, sock);
}

let looks = 0;
/** Somebody can have changed it on another device since. Until the server has said what it is now, the edit waits, and after a while it is asked again. */
function lookFor(edit: Edit, sock: NonNullable<ReturnType<typeof line>>): void {
	const requestId = `edit:${++looks}:${edit.messageId}`;
	edit.look = { over: sock, asked: requestId };
	sock.emit('load-history', { requestId, channelId: edit.channelId, aroundMessageId: edit.messageId, limit: 1 });
	show(edit);
	clearTimeout(edit.timer);
	edit.timer = setTimeout(() => { if (isCurrent(edit) && line() === sock) lookFor(edit, sock); }, editPatience.ask);
}
/** The answer to that. `code`: why there are no messages. False when it was not asked here. */
export function _messageOfEdit({ requestId, messages, code, error }: { requestId?: string; messages?: Message[]; code?: string; error?: string }): boolean {
	const edit = [...underWay.values()].find(({ look }) => look?.asked && look.asked === requestId);
	if (!edit) return false;
	if (edit.look!.over !== line()) return true;
	// That nobody is signed in over this connection any more is no word about the room.
	if (code === 'denied' && !/authentication/i.test(error ?? '')) refuse(edit, { code: 'access_denied' });
	// It is not there any more, or an older server cannot look for it. What the server says to the edit itself decides then.
	else if (messages || code === 'gone') {
		edit.look!.asked = null;
		decide(edit, messages?.find((message) => message.id === edit.messageId));
	}
	return true;
}

/** Rooms with an edit that has not gone out over this connection. It waits for them. */
export const _roomsWithEdits = (): string[] =>
	[...new Set([...underWay.values()].filter((edit) => edit.over !== getSocket()).map((edit) => edit.channelId))];

export const _editsWait = (channelId: string): boolean => [...underWay.values()].some((edit) => edit.channelId === channelId);

/** The room is not there any more, or does not open. */
export function _editsWithoutRoom(channelId: string): void {
	for (const edit of [...underWay.values()]) if (edit.channelId === channelId) refuse(edit, { code: 'access_denied' });
}

/** Somebody else removed the message, or its time was over: what was being written about it is not lost with it. */
export function _messageWithEditGone(channelId: string, messageId: string): void {
	const edit = underWay.get(messageId);
	const words = typed.get(messageId);
	typed.delete(messageId);
	const gone = { code: 'message_gone' };
	if (edit) { edit.before = undefined; refuse(edit, gone); }
	else if (words) {
		const lost: RefusedEdit = { channelId, messageId, newText: words, words, reason: why(gone), answer: gone, gone: true, kept: false };
		put(lost);
		tell(lost);
	}
}
/** Its writer removes the message, and the edit with it. Returns the way back, for when the message stays after all. */
export function _withoutItsEdit(messageId: string): () => void {
	const words = typed.get(messageId);
	typed.delete(messageId);
	const edit = underWay.get(messageId);
	const db = getWabiDB();
	let taken: Promise<QueuedAction | null> | undefined;
	if (edit) {
		end(edit);
		// One that never left changed nothing on the server.
		paint(edit, { ...(edit.left ? null : edit.before), ...NOTHING_UNDER_WAY });
		taken = db?.settleEdit(payloadOf(edit)).catch((error) => { warn(error); return null; });
	}
	const putBack = forgetRefusedEdit(messageId);
	return () => {
		if (words !== undefined) typed.set(messageId, words);
		putBack();
		if (!edit || get(refused)[messageId] || underWay.has(messageId)) return;
		edit.kept = false;
		goesOn(edit);
		void taken?.then(async (entry) => {
			if (!entry || !isCurrent(edit)) return;
			await db!.putBack(entry);
			edit.kept = true;
		}).catch(warn);
	};
}

// ---------------------------------------------------------------- being written

/** Words in an edit field that are not saved, by message. They outlive the field: a row that scrolls out of sight takes it along, and so does a visit to another room. */
const typed = new Map<string, string>();
export const typedEdit = (messageId: string): string | undefined => typed.get(messageId);
export function rememberTypedEdit(messageId: string, words: string | null): void {
	if (words?.trim()) typed.set(messageId, words);
	else typed.delete(messageId);
}

// ---------------------------------------------------------------- what the queue holds

let reading = 0;
let owner: string | null | undefined;
/** What another tab has just sent. That one hears the answer (wabidb/queue), and this one leaves it alone until then. */
let sentElsewhere: QueuedAction[] = [];
export const _editsElsewhere = (): QueuedAction[] => sentElsewhere;
/** Another account or another server: nothing here is theirs. */
export function _forgetEdits(): void {
	for (const edit of underWay.values()) clearTimeout(edit.timer);
	sentElsewhere = [];
	underWay.clear();
	sealedAnew.clear();
	wentAs.clear();
	typed.clear();
	refused.set({});
}
/** Edits kept on this device, from before the page was loaded or from another tab. `here`: this tab changed the queue. Returns the rooms of those that are new here. */
export async function _readEdits(here: boolean): Promise<string[]> {
	const turn = ++reading;
	const realm = groupMembership.realm();
	if (owner !== undefined && owner !== realm) _forgetEdits();
	owner = realm;
	const all = realm ? (await getWabiDB()?.listQueue() ?? []).filter((action) => action.type === 'edit-message' && action.status !== 'synced' && action.authority?.realm === realm) : [];
	if (turn !== reading || groupMembership.realm() !== realm) return [];
	const rooms = new Set<string>();
	sentElsewhere = all.filter((action) => action.status === 'pending' && !underWay.has((action.payload as EditPayload).messageId) && getWabiDB()?.isElsewhere(action));
	const holds = ({ messageId, newText }: EditPayload) => all.some(({ payload }) => (payload as EditPayload).messageId === messageId && (payload as EditPayload).newText === newText);
	for (const action of all.sort((a, b) => a.createdAt - b.createdAt)) {
		const payload = payloadOf(action.payload as EditPayload);
		const { messageId, newText } = payload;
		const words = isE2eeEnvelopeText(newText) ? null : newText;
		const ours = underWay.get(messageId);
		if (action.status === 'failed') {
			const answer = { code: action.reason, error: action.error };
			// Refused before it went out (wabidb/drain.ts), or in another tab.
			if (ours?.newText === newText) refuse(ours, answer, !here);
			// One without a name of its own is from an earlier Wabi, which did not say why. Settings counts it.
			else if (!ours && !get(refused)[messageId] && action.id.startsWith('edit:')) {
				put({ ...payload, words, reason: why(answer), answer, gone: action.reason === 'message_gone', kept: true });
			}
		} else if (!ours && !here && !sentElsewhere.includes(action) && get(refused)[messageId]?.newText !== newText) {
			const row = findRow(get(channelMessages), payload.channelId, messageId);
			// Nothing of ours is painted on it, so the server has these words.
			if (row && wireTextOf(row) === newText) { void getWabiDB()?.settleEdit(payload).catch(warn); continue; }
			show(begin({ ...payload, words, shown: { text: newText, isEdited: true, entities: undefined, ...(words === null ? { encrypted: true } : {}) } },
				action.authority?.membershipRevision, { was: action.was, left: true, kept: true }));
			rooms.add(payload.channelId);
		}
	}
	// Another tab has seen to these.
	for (const edit of [...underWay.values()]) if (edit.kept && !holds(edit)) { end(edit); paint(edit, NOTHING_UNDER_WAY); }
	if (!here) for (const edit of Object.values(get(refused))) if (edit.kept && !holds(edit)) drop(edit.messageId);
	return [...rooms];
}
