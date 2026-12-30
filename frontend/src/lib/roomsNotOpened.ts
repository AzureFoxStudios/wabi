import { writable } from 'svelte/store';

/** Rooms the server refused to open or never answered about. What is in them is not known, so they are not called empty. */
export const roomsNotOpened = writable<Record<string, boolean>>({});

export function markNotOpened(channelId: string, not = true): void {
	roomsNotOpened.update((state) => (Boolean(state[channelId]) === not ? state : { ...state, [channelId]: not }));
}
