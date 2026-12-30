/** A message that was not sent into a room nobody has open: its writer is told, and can go there. */
import { get } from 'svelte/store';
import { _ } from './i18n';
import { channels } from './channelStore';
import { isPrivateConversationType } from './privacy/privacyState';
import { roomName } from './pickableRooms';
import { currentUser } from './presenceStore';
import { askForPlace, type WabiNavTarget } from './pwa/deepLink';
import { toast } from './toast';
import { followUnsentMessages, whenNotSent } from './unsentMessages';
import { userLookup } from './userLookupStore';
import type { MessagePayload, QueuedAction } from './wabidb/types';

/** One way per place, so that five messages into one room are one toast. */
const ways = new Map<string, () => void>();
function wayTo(target: WabiNavTarget): () => void {
	const name = JSON.stringify(target);
	const way = ways.get(name) ?? (() => askForPlace(target));
	ways.set(name, way);
	return way;
}

/** What the room of an unsent message is called, and the way there. Null when it is gone. */
export function roomOfUnsent(channelId: string): { name: string; show: () => void } | null {
	const channel = get(channels).find((entry) => entry.id === channelId);
	return channel ? {
		name: roomName(channel, get(currentUser), get(userLookup)),
		show: wayTo({ kind: isPrivateConversationType(channel.type) ? 'dm' : 'channel', channelId })
	} : null;
}

export function sayNotSent(action: QueuedAction, reason: string | null): void {
	const room = roomOfUnsent((action.payload as MessagePayload).channelId);
	const words = room
		? get(_)(reason ? 'delivery.not_sent_to' : 'delivery.unconfirmed_to', { values: { room: room.name, reason: reason ?? '' } })
		: get(_)(reason ? 'delivery.not_sent' : 'delivery.unconfirmed_gone', { values: { reason: reason ?? '' } });
	// A room that is gone has no page. Settings › Storage lists what is left of it.
	toast(words, { tone: 'error', timeout: 10_000, action: get(_)('panels.show'), onAction: room?.show ?? wayTo({ kind: 'settings', section: 'storage' }) });
}

/** For the app shell: rooms show what is kept on this device, and nobody has to look for a message that failed. */
export function startUnsentMessages(): () => void {
	whenNotSent(sayNotSent);
	return followUnsentMessages();
}
