/** What the writer of a message or an edit that did not go out can do with it: the buttons under its row. */
import { get } from 'svelte/store';
import { _ } from './i18n';
import { copyAndSay } from './clipboard';
import { returnToComposer, type ReturnedMessage } from './composerHandoff';
import { forgetRefusedEdit, putBackRefusedEdit, type RefusedEdit } from './messageEdits';
import { showToast, toast } from './toast';
import { canBeRead, sendAgain, takeUnsent } from './unsentMessages';
import type { SendMessageResult } from './messageStore';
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
const say = (key: string) => get(_)(key);

/** Null where nothing can be done: it is on its way, or it is a message like any other. `takeBack`: into another field than the room's message box. */
export function unsentActs(channelId: string, row: Message, takeBack?: TakeBack): UnsentActs | null {
	if (row.deliveryState !== 'queued' && row.deliveryState !== 'failed') return null;
	const remove = () => void removeUnsent(channelId, row);
	if (!canBeRead(row)) return { remove };
	const words = row.text?.trim();
	const failed = row.deliveryState === 'failed';
	return {
		tryAgain: failed ? () => void tryAgain(channelId, row) : undefined,
		edit: words && !row.gifUrl && !row.fileUrl && !row.files?.length ? () => void editUnsent(channelId, row, takeBack) : undefined,
		copy: failed && words ? () => void copyAndSay(row.text) : undefined,
		remove
	};
}

async function tryAgain(channelId: string, row: Message): Promise<void> {
	const result = await sendAgain(channelId, row).catch((error): SendMessageResult => {
		console.warn('[unsent] Could not send again', error);
		return { ok: false, reason: 'queue_failed' };
	});
	if (result?.ok === false && !result.told) showToast(say(result.reason === 'files_stay' ? 'delivery.why_e2ee_attachment_invalid' : 'chat_composer.message_not_sent'), 'error');
}

export async function editUnsent(channelId: string, row: Message, takeBack: TakeBack = returnToComposer): Promise<void> {
	const putBack = await takeUnsent(channelId, row);
	if (!putBack) { toast(say('delivery.on_its_way')); return; }
	if (await takeBack(channelId, row.text, { replyTo: row.replyTo, entities: row.entities })) return;
	putBack();
	showToast(say('delivery.box_closed'), 'error');
}

async function removeUnsent(channelId: string, row: Message): Promise<void> {
	const putBack = await takeUnsent(channelId, row);
	if (putBack) toast(say('delivery.removed'), { action: say('delivery.undo'), onAction: putBack });
	else toast(say('delivery.on_its_way'));
}

/** The same for an edit that was not taken. `open`: where its words can be worked on again. */
export function refusedEditActs(edit: RefusedEdit, open?: (words: string) => void): UnsentActs {
	const { words } = edit;
	return {
		edit: words !== null && open ? () => open(words) : undefined,
		copy: words !== null ? () => void copyAndSay(words) : undefined,
		discard: () => {
			forgetRefusedEdit(edit.messageId);
			toast(say('delivery.edit_discarded'), { action: say('delivery.undo'), onAction: () => putBackRefusedEdit(edit) });
		}
	};
}
