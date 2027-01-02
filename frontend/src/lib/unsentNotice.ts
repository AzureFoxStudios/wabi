/** A message or an edit that did not reach its room, or a chat that was not deleted: whoever did it is told, and can go there. */
import { tick } from 'svelte';
import { get } from 'svelte/store';
import { _ } from './i18n';
import { channels } from './channelStore';
import { whenChatStays } from './dm/deletedLater';
import { isPrivateConversationType } from './privacy/privacyState';
import { roomName } from './pickableRooms';
import { currentUser } from './presenceStore';
import { copyAndSay } from './clipboard';
import { roomsInView } from './historyRuns';
import { whenEditRefused, type RefusedEdit } from './messageEdits';
import { openMessage } from './messageLinks';
import { showMessage } from './messagePagination';
import { channelMessages, isUnsentRow } from './messageStore';
import { askForPlace } from './pwa/deepLink';
import { toast } from './toast';
import { followUnsentMessages, whenNotSent } from './unsentMessages';
import { userLookup } from './userLookupStore';
import { findEverywhere, pageOf } from './windowing/panelPages';

/** One way per place, so that five messages into one room are one toast. */
const ways = new Map<string, () => void>();
function wayTo(place: string, go: () => void): () => void {
	const way = ways.get(place) ?? go;
	ways.set(place, way);
	return way;
}

/** What was not sent stands at the end of its room, where one that opens now begins. One that is open already can show another part of it. */
async function showUnsent(channelId: string, kind: 'dm' | 'channel', id?: string): Promise<void> {
	const wasOpen = roomsInView().includes(channelId);
	askForPlace({ kind, channelId });
	// Settings closes, and gives the focus back to what it was opened from.
	await tick();
	const row = wasOpen && get(channelMessages)[channelId]?.findLast((message) => isUnsentRow(message) && (!id || message.id === id));
	if (row) showMessage(channelId, row.id);
}

/** What the room of an unsent message is called, and the way there: to this message, if one is named, or to the last one that was not sent. Null when the room is gone. */
export function roomOfUnsent(channelId: string, messageId?: string): { name: string; show: () => void } | null {
	const channel = get(channels).find((entry) => entry.id === channelId);
	if (!channel) return null;
	const kind = isPrivateConversationType(channel.type) ? 'dm' : 'channel';
	return {
		name: roomName(channel, get(currentUser), get(userLookup)),
		show: wayTo(`${channelId} ${messageId ?? ''}`, () => {
			// It is on the server, and can stand far back.
			if (messageId && !isUnsentRow({ id: messageId })) openMessage(channelId, messageId);
			else void showUnsent(channelId, kind, messageId);
		})
	};
}

/** The end of a message is on the screen and nothing lies over it: there it says itself what became of it, or of its edit. */
const inSight = (messageId: string): boolean => typeof document !== 'undefined' &&
	findEverywhere(`[data-message-id="${CSS.escape(messageId)}"]`).some((row) => {
		const { left, right, bottom } = row.getBoundingClientRect();
		return row.contains(pageOf(row).elementFromPoint((left + right) / 2, bottom - 2));
	});

export async function sayNotSent(channelId: string, messageId: string, reason: string | null): Promise<void> {
	if (roomsInView().includes(channelId)) {
		// It has just got its reason and its buttons, and its room goes on showing its end.
		await tick();
		if (typeof document === 'undefined' || inSight(messageId)) return;
	}
	const room = roomOfUnsent(channelId);
	const words = room
		? get(_)(reason ? 'delivery.not_sent_to' : 'delivery.unconfirmed_to', { values: { room: room.name, reason: reason ?? '' } })
		: get(_)(reason ? 'delivery.not_sent' : 'delivery.unconfirmed_gone', { values: { reason: reason ?? '' } });
	// A room that is gone has no page. Settings › Storage lists what is left of it.
	toast(words, { tone: 'error', timeout: 10_000, action: get(_)('panels.show'), onAction: room?.show ?? wayTo('settings', () => askForPlace({ kind: 'settings', section: 'storage' })) });
}

/** Also said with the room open: an edited message can stand far above what is on the screen. */
export function sayEditNotSaved({ channelId, messageId, words, reason, gone }: RefusedEdit): void {
	if (!gone && inSight(messageId)) return;
	const room = roomOfUnsent(channelId, messageId);
	const text = get(_)(room && !roomsInView().includes(channelId) ? 'delivery.edit_not_saved_in' : 'delivery.edit_not_saved', { values: { room: room?.name ?? '', reason } });
	const act = room && !gone ? { action: get(_)('panels.show'), onAction: room.show }
		: words !== null ? { action: get(_)('delivery.copy'), onAction: () => void copyAndSay(words) } : {};
	toast(text, { tone: 'error', timeout: 10_000, ...act });
}

export function sayChatStays(channelId: string, reason: string): void {
	const room = roomOfUnsent(channelId);
	if (room) toast(get(_)('dm.not_deleted', { values: { name: room.name, reason } }), { tone: 'error', timeout: 10_000, action: get(_)('panels.show'), onAction: room.show });
}

/** For the app shell: rooms show what is kept on this device, and nobody has to look for a message that failed. */
export function startUnsentMessages(): () => void {
	whenNotSent((...what) => void sayNotSent(...what));
	whenEditRefused(sayEditNotSaved);
	whenChatStays(sayChatStays);
	return followUnsentMessages();
}
