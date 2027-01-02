/** The commands of the bots in one channel, for the list that opens with "/". The server says which there are. */
import { getAuthToken } from '$lib/authSession';

export interface BotCommand {
	name: string; description: string;
	botUserId: number; botName: string; picture: string | null;
	/** What is sent: "/roll", or "/roll@dice" where two bots have the same one. */
	typed: string;
}

/** Null when nobody knows: then what was known before stays. */
export async function loadBotCommands(server: string, channelId: string, get: typeof fetch = fetch): Promise<BotCommand[] | null> {
	const token = getAuthToken(server);
	if (!token) return null;
	try {
		const response = await get(`${server}/api/bot/channel-commands?channelId=${encodeURIComponent(channelId)}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
		return response.ok ? readBotCommands(await response.json()) : null;
	} catch { return null; }
}

export function readBotCommands(body: unknown): BotCommand[] {
	const rows = (body as { commands?: unknown } | null)?.commands;
	return (Array.isArray(rows) ? rows : []).flatMap((row) =>
		typeof row?.name === 'string' && typeof row.typed === 'string' && typeof row.botName === 'string' && typeof row.botUserId === 'number'
			? [{ name: row.name, typed: row.typed, botName: row.botName, botUserId: row.botUserId, description: String(row.description ?? ''), picture: typeof row.picture === 'string' && row.picture ? row.picture : null }]
			: []);
}

/** "/ro" finds "/roll", and "/roll@di" the one of dice. */
export function matchingBotCommands(before: string, commands: readonly BotCommand[]): BotCommand[] {
	const typed = before.toLowerCase();
	return commands.filter(({ name, botName }) => `/${name}@${botName.replace(/\s+/g, '').toLowerCase()}`.startsWith(typed));
}

/** Whether a line calls one of these bots. It is a message then, however much it looks like a slip for one of Wabi's own commands. */
export function isForABot(line: string, commands: readonly BotCommand[]): boolean {
	const name = /^\/([a-z0-9_-]+)(?=[\s@]|$)/i.exec(line.trim())?.[1].toLowerCase();
	return name !== undefined && commands.some((command) => command.name === name);
}
