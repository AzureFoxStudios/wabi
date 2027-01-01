/** A message or an edit that did not reach its room: its writer is told, and can go there. */
import { get } from 'svelte/store';
import { _ } from './i18n';
import { channels } from './channelStore';
import { isPrivateConversationType } from './privacy/privacyState';
import { roomName } from './pickableRooms';
import { currentUser } from './presenceStore';
import { copyAndSay } from './clipboard';
import { roomsInView } from './historyRuns';
import { whenEditRefused, type RefusedEdit } from './messageEdits';
import { openMessage } from './messageLinks';
import { askForPlace, type WabiNavTarget } from './pwa/deepLink';
import { toast } from './toast';
import { followUnsentMessages, whenNotSent } from './unsentMessages';
import { userLookup } from './userLookupStore';

/** One way per place, so that five messages into one room are one toast. */
const ways = new Map<string, () => void>();
function wayTo(target: WabiNavTarget | { channelId: string; messageId: string }): () => void {
	const name = JSON.stringify(target);
	const way = ways.get(name) ?? ('kind' in target ? () => askForPlace(target) : () => openMessage(target.channelId, target.messageId));
	ways.set(name, way);
	return way;
}

/** What the room of an unsent message is called, and the way there, to one message in it if that is what it is about: it can stand far back. Null when it is gone. */
export function roomOfUnsent(channelId: string, messageId?: string): { name: string; show: () => void } | null {
	const channel = get(channels).find((entry) => entry.id === channelId);
	return channel ? {
		name: roomName(channel, get(currentUser), get(userLookup)),
		show: wayTo(messageId ? { channelId, messageId } : { kind: isPrivateConversationType(channel.type) ? 'dm' : 'channel', channelId })
	} : null;
}

export function sayNotSent(channelId: string, reason: string | null): void {
	const room = roomOfUnsent(channelId);
	const words = room
		? get(_)(reason ? 'delivery.not_sent_to' : 'delivery.unconfirmed_to', { values: { room: room.name, reason: reason ?? '' } })
		: get(_)(reason ? 'delivery.not_sent' : 'delivery.unconfirmed_gone', { values: { reason: reason ?? '' } });
	// A room that is gone has no page. Settings › Storage lists what is left of it.
	toast(words, { tone: 'error', timeout: 10_000, action: get(_)('panels.show'), onAction: room?.show ?? wayTo({ kind: 'settings', section: 'storage' }) });
}

/** The end of a message is on the screen and nothing lies over it: there it says itself what became of its edit. */
const inSight = (messageId: string): boolean => typeof document !== 'undefined' &&
	[...document.querySelectorAll(`[data-message-id="${CSS.escape(messageId)}"]`)].some((row) => {
		const { left, right, bottom } = row.getBoundingClientRect();
		return row.contains(document.elementFromPoint((left + right) / 2, bottom - 2));
	});

/** Also said with the room open: an edited message can stand far above what is on the screen. */
export function sayEditNotSaved({ channelId, messageId, words, reason, gone }: RefusedEdit): void {
	if (!gone && inSight(messageId)) return;
	const room = roomOfUnsent(channelId, messageId);
	const text = get(_)(room && !roomsInView().includes(channelId) ? 'delivery.edit_not_saved_in' : 'delivery.edit_not_saved', { values: { room: room?.name ?? '', reason } });
	const act = room && !gone ? { action: get(_)('panels.show'), onAction: room.show }
		: words !== null ? { action: get(_)('delivery.copy'), onAction: () => void copyAndSay(words) } : {};
	toast(text, { tone: 'error', timeout: 10_000, ...act });
}

/** For the app shell: rooms show what is kept on this device, and nobody has to look for a message that failed. */
export function startUnsentMessages(): () => void {
	whenNotSent(sayNotSent);
	whenEditRefused(sayEditNotSaved);
	return followUnsentMessages();
}
