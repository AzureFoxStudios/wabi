/**
 * What the owner reads about the server's bots: the list of them (`/api/bot/list`) and what one of
 * them did (`/api/bot/audit`). The server leaves out which private chat a line is about, unless the
 * owner chose otherwise; nothing here tries to find it out.
 */
import { readMyAiLog, type MyAiLogLine } from './myAi';

export type Place = { server: string; token: string; fetch?: typeof fetch };
export type ServerBot = { id: number; name: string | null; off: boolean };
/** `old`: this server does not know the question. */
export type Answer<T> = { view: 'ready'; data: T } | { view: 'old' | 'error' };

export const LOG_STEP = 100;
/** The most the server gives. */
export const LOG_MOST = 1000;

async function ask(place: Place, path: string): Promise<Answer<Record<string, unknown>>> {
	try {
		const response = await (place.fetch ?? fetch)(`${place.server}/api/bot/${path}`, { headers: { Authorization: `Bearer ${place.token}` } });
		const body: unknown = await response.json().catch(() => null);
		if (response.ok && body && typeof body === 'object') return { view: 'ready', data: body as Record<string, unknown> };
		// A route that is not there answers without the server's own kind of error.
		return { view: response.status === 404 && typeof (body as { error?: unknown } | null)?.error !== 'string' ? 'old' : 'error' };
	} catch {
		return { view: 'error' };
	}
}

export async function loadBots(place: Place): Promise<Answer<ServerBot[]>> {
	const answer = await ask(place, 'list');
	if (answer.view !== 'ready') return answer;
	if (!Array.isArray(answer.data.bots)) return { view: 'error' };
	const bots: ServerBot[] = [];
	for (const bot of answer.data.bots as Record<string, unknown>[]) {
		// A list with holes would hide a bot.
		if (typeof bot?.botUserId !== 'number') return { view: 'error' };
		bots.push({ id: bot.botUserId, name: typeof bot.username === 'string' ? bot.username : null, off: bot.switchedOff === true });
	}
	bots.sort((a, b) => Number(a.off) - Number(b.off) || (a.name ?? '').localeCompare(b.name ?? '') || a.id - b.id);
	return { view: 'ready', data: bots };
}

export type BotLog = {
	/** Newest first. */
	lines: MyAiLogLine[];
	/** The owner chose that private chats are shown with their number. */
	namesPrivateChats: boolean;
	more: boolean;
};

export async function loadBotLog(place: Place, bot: number, limit: number): Promise<Answer<BotLog>> {
	const answer = await ask(place, `audit?botUserId=${bot}&limit=${limit}`);
	if (answer.view !== 'ready') return answer;
	const read = readMyAiLog(answer.data);
	if (!read) return { view: 'error' };
	// Who acted in a private chat would say whose chat it is.
	const lines = read.lines.map((line) => (line.place === 'private_chat' ? { ...line, by: null } : line));
	return { view: 'ready', data: { lines, namesPrivateChats: answer.data.privateChatIds === 'kept', more: lines.length >= limit && limit < LOG_MOST } };
}
