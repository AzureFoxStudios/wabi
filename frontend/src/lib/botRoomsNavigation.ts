/**
 * How other screens lead to Bot rooms (Server Center › Channels), and which bots were made since
 * sign-in. Kept apart from the panel and the app shell so small components can use it.
 */
import { get, writable } from 'svelte/store';
import type { BotAccount } from './botRoomAccess';
import { getServerUrl } from './serverUrl';

/**
 * Bots made in this visit, by server. The member lists arrive at sign-in and the server does
 * not announce a new bot, so without this a bot made a moment ago would be missing until reload.
 */
export const botsMadeHere = writable<{ server: string; bot: BotAccount }[]>([]);

export function rememberBotMade(server: string, bot: BotAccount): void {
	if (get(botsMadeHere).some((made) => made.server === server && made.bot.id === bot.id)) return;
	botsMadeHere.update((list) => [...list, { server, bot }]);
}

/** The bot whose rooms the owner asked to see; Bot rooms takes it once and clears it. */
export const requestedBotRooms = writable<{ server: string; botUserId: number } | null>(null);

export async function openBotRooms(botUserId: number): Promise<void> {
	requestedBotRooms.set({ server: getServerUrl(), botUserId });
	const { openAdminSection } = await import('./adminNavigationState');
	openAdminSection('channels');
}
