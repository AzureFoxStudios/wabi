/** The pinned messages of a room, also those further back than the rows on screen. */
import { get, writable } from 'svelte/store';
import type { Message } from './socket-types';
import { getSocket } from './socketConnection';
import { withoutMoving } from './messagePagination';

export const channelPins = writable<Record<string, Message[]>>({});

/** Pins of the rows shown and of the rest of the room, oldest first. A row shown is the newer word. */
export function pinnedIn(rows: Message[], elsewhere: Message[] | undefined): Message[] {
	const shown = new Set(rows.map((row) => row.id));
	const pinned = rows.filter((row) => row.isPinned);
	const others = (elsewhere ?? []).filter((row) => !shown.has(row.id));
	return others.length ? [...others, ...pinned].sort((a, b) => a.timestamp - b.timestamp) : pinned;
}

export function loadPins(channelId: string): void {
	const sock = getSocket();
	if (sock && sock.connected !== false) sock.emit('load-pins', { channelId });
}

export function _setPins(channelId: string, messages: Message[]): void {
	withoutMoving(channelId, () => channelPins.update((pins) => ({ ...pins, [channelId]: messages })));
}

/** A message was pinned, unpinned, changed or removed. */
export function _notePin(channelId: string, messageId: string, how: 'pinned' | 'changed' | 'gone'): void {
	const known = get(channelPins)[channelId];
	if (!known) return;
	const listed = known.some((message) => message.id === messageId);
	if (how === 'gone') { if (listed) _setPins(channelId, known.filter((message) => message.id !== messageId)); }
	else if (listed !== (how === 'pinned')) loadPins(channelId);
}

export function _forgetPins(channelId?: string): void {
	if (channelId === undefined) channelPins.set({});
	else channelPins.update(({ [channelId]: _gone, ...rest }) => rest);
}
