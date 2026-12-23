import { get, writable } from 'svelte/store';

/**
 * Something shared from another app, on its way to the message box of the room the person chose.
 * The message box takes it as a draft; sending stays the person's own press, on the room's own path
 * (preview, limits, encryption).
 */
export interface SharedIntoRoom {
	id: string;
	channelId: string;
	text: string;
	files: File[];
	/** It is in the message box now. */
	taken: () => void;
	/** The message box went away before it had everything; nothing of it was put in. */
	back: () => void;
}

export const sharedIntoRoom = writable<SharedIntoRoom | null>(null);

/** Once, and only for the room that was chosen. */
export function takeSharedIntoRoom(id: string, channelId: string): SharedIntoRoom | null {
	const waiting = get(sharedIntoRoom);
	if (!waiting || waiting.id !== id || waiting.channelId !== channelId) return null;
	sharedIntoRoom.set(null);
	return waiting;
}
