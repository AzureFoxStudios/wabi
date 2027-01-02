/** What the writer of a message or an edit that did not go out can do with it: the buttons under its row. */
import { get } from 'svelte/store';
import { _ } from './i18n';
import { copyAndSay } from './clipboard';
import { ownBox, returnToComposer, type ReturnedMessage } from './composerHandoff';
import { findRow } from './historyRuns';
import { forgetRefusedEdit, _presentId, type RefusedEdit } from './messageEdits';
import { showToast, toast } from './toast';
import { canBeRead, sendAgain, takeUnsent } from './unsentMessages';
import { channelMessages, isUnsentRow, type SendMessageResult } from './messageStore';
import type { Message } from './socket-types';

export interface UnsentActs {
	tryAgain?: () => void;
	/** Its words go back into the message box. A file cannot: it is on the server already, not in the box. */
	edit?: () => void;
	copy?: () => void;
	remove?: () => void;
	/** For an edit: the message itself stays. */
	discard?: () => void;
}
/** Puts the words of a message where they can be worked on again. False when nothing there can take them now. */
export type TakeBack = (channelId: string, words: string, returned: ReturnedMessage) => boolean | Promise<boolean>;
/** For a row or a message box, while it is being made: into the box of the same view, also when its room is open a second time. */
export function intoOwnBox(): TakeBack {
	const box = ownBox();
	return (channelId, words, returned) => returnToComposer(channelId, words, returned, box);
}
const say = (key: string) => get(_)(key);

/** Null where nothing can be done: it is on its way, or it is a message like any other. `takeBack`: into which field its words go back. Null: they would not fit there. */
export function unsentActs(channelId: string, row: Message, takeBack?: TakeBack | null): UnsentActs | null {
	if (row.deliveryState !== 'queued' && row.deliveryState !== 'failed') return null;
	const remove = () => void removeUnsent(channelId, row);
	if (!canBeRead(row)) return { remove };
	const words = row.text?.trim();
	const failed = row.deliveryState === 'failed';
	return {
		tryAgain: failed ? () => void tryAgain(channelId, row) : undefined,
		edit: takeBack !== null && words && !row.gifUrl && !row.fileUrl && !row.files?.length ? () => void editUnsent(channelId, row, takeBack) : undefined,
		copy: failed && words ? () => void copyAndSay(row.text) : undefined,
		remove
	};
}

/** Just being taken out of its room: a second press does nothing. */
const taking = new Set<string>();

async function tryAgain(channelId: string, row: Message): Promise<void> {
	if (taking.has(String(row.clientMessageId ?? row.id))) return;
	const result = await sendAgain(channelId, row).catch((error): SendMessageResult => {
		console.warn('[unsent] Could not send again', error);
		return { ok: false, reason: 'queue_failed' };
	});
	if (result?.ok !== false || result.told) return;
	if (result.reason === 'elsewhere') toast(say('delivery.on_its_way'));
	else showToast(say(result.reason === 'files_stay' ? 'delivery.why_e2ee_attachment_invalid' : 'delivery.not_taken_back'), 'error');
}

/** Takes it out, and gives the way back to `then`. When this device cannot, it stays and its writer hears that. */
async function take(channelId: string, row: Message, then: (putBack: () => void) => unknown): Promise<void> {
	const id = String(row.clientMessageId ?? row.id);
	if (taking.has(id)) return;
	taking.add(id);
	try {
		const putBack = await takeUnsent(channelId, row);
		if (putBack) await then(putBack);
		else if (putBack === null) toast(say('delivery.on_its_way'));
	} catch (error) {
		console.warn('[unsent] Could not take a message back', error);
		showToast(say('delivery.not_taken_back'), 'error');
	} finally { taking.delete(id); }
}

export const editUnsent = (channelId: string, row: Message, takeBack: TakeBack = returnToComposer): Promise<void> => take(channelId, row, async (putBack) => {
	if (await takeBack(channelId, row.text, { replyTo: row.replyTo, entities: row.entities, isSpoiler: row.isSpoiler })) return;
	putBack();
	showToast(say('delivery.box_closed'), 'error');
});

const removeUnsent = (channelId: string, row: Message): Promise<void> => take(channelId, row, (putBack) =>
	toast(say('delivery.removed'), { action: say('delivery.undo'), onAction: putBack }));

/**
 * What the Up key opens in a room, among this person's rows there. What waits for a connection was written after all that
 * is there: `edit` puts its words back into the box. Otherwise it is the last message that is in the room or just going
 * there. One that was not sent is left to the buttons under it, for whoever presses them has read why.
 */
export function lastWritten(channelId: string, own: readonly Message[], takeBack?: TakeBack): { row: Message; edit?: () => void } | null {
	const acts = (row: Message) => isUnsentRow(row) ? unsentActs(channelId, row, takeBack) : null;
	const waits = own.findLast((row) => row.deliveryState === 'queued' && acts(row)?.edit);
	if (waits) return { row: waits, edit: acts(waits)!.edit };
	const there = own.findLast((row) => !acts(row));
	return there ? { row: there } : null;
}

/** What was opened for an edit while it was on its way, if it waits or was refused since and its words can go back into the box. Null when its writer has taken it away. */
export function unsentSince(channelId: string, id: string): Message | null | undefined {
	const present = _presentId(channelId, id);
	if (!isUnsentRow({ id: present })) return undefined;
	const state = get(channelMessages);
	const row = findRow(state, channelId, present);
	if (!row) return state[channelId] ? null : undefined;
	return unsentActs(channelId, row)?.edit ? row : undefined;
}

/** The same for an edit that was not taken. `open`: where its words can be worked on again. */
export function refusedEditActs(edit: RefusedEdit, open?: (words: string) => void): UnsentActs {
	const { words } = edit;
	return {
		edit: words !== null && open ? () => open(words) : undefined,
		copy: words !== null ? () => void copyAndSay(words) : undefined,
		discard: () => {
			const putBack = forgetRefusedEdit(edit.messageId);
			toast(say('delivery.edit_discarded'), { action: say('delivery.undo'), onAction: putBack });
		}
	};
}
