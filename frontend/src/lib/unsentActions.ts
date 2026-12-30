/** What the writer of a message that did not go out can do with it: the buttons under its row. */
import { get } from 'svelte/store';
import { _ } from './i18n';
import { copyOrSay } from './clipboard';
import { returnToComposer } from './composerHandoff';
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
}
const say = (key: string) => get(_)(key);

/** Null where nothing can be done: it is on its way, or it is a message like any other. */
export function unsentActs(channelId: string, row: Message): UnsentActs | null {
	if (row.deliveryState !== 'queued' && row.deliveryState !== 'failed') return null;
	const remove = () => void removeUnsent(channelId, row);
	if (!canBeRead(row)) return { remove };
	const words = row.text?.trim();
	const failed = row.deliveryState === 'failed';
	return {
		tryAgain: failed ? () => void tryAgain(channelId, row) : undefined,
		edit: words && !row.gifUrl && !row.fileUrl && !row.files?.length ? () => void editUnsent(channelId, row) : undefined,
		copy: failed && words ? () => void copyOrSay(row.text).then((copied) => { if (copied) toast(say('my_ai.copied')); }) : undefined,
		remove
	};
}

async function tryAgain(channelId: string, row: Message): Promise<void> {
	const result = await sendAgain(channelId, row).catch((error): SendMessageResult => {
		console.warn('[unsent] Could not send again', error);
		return { ok: false, reason: 'queue_failed' };
	});
	if (result?.ok === false && !result.told) showToast(say('chat_composer.message_not_sent'), 'error');
}

export async function editUnsent(channelId: string, row: Message): Promise<void> {
	const putBack = await takeUnsent(channelId, row);
	if (!putBack) { toast(say('delivery.on_its_way')); return; }
	if (await returnToComposer(channelId, row.text, { replyTo: row.replyTo, entities: row.entities })) return;
	putBack();
	showToast(say('delivery.box_closed'), 'error');
}

async function removeUnsent(channelId: string, row: Message): Promise<void> {
	const putBack = await takeUnsent(channelId, row);
	if (putBack) toast(say('delivery.removed'), { action: say('delivery.undo'), onAction: putBack });
	else toast(say('delivery.on_its_way'));
}
