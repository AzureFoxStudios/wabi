/**
 * Between two panels of Server Center › Channels: the AI panel sends the owner to "Rooms a bot
 * may use" with its bot chosen, and that panel says when it has saved.
 */
import { writable } from 'svelte/store';
import type { BotAccount } from './botRoomAccess';

/** The bot to open there. Taken by the rooms panel, which sets it back to null. */
export const botRoomsRequest = writable<BotAccount | null>(null);

/** Counts saves, so that a list of a bot's rooms elsewhere on the screen can be read again. */
export const botRoomsSaves = writable(0);
