/** Bot commands of one channel, fetched when somebody types `/`. */
import { writable } from 'svelte/store';
import { getAuthToken } from '$lib/authSession';
import { activeServerUrl } from '$lib/serverUrl';
import { get } from 'svelte/store';

export type BotCommandRow = { name: string; description: string; botUserId: number; botName: string; picture: string | null; typed: string };

const cache = new Map<string, BotCommandRow[]>();
export const botCommands = writable<BotCommandRow[]>([]);

export async function loadBotCommands(channelId: string): Promise<void> {
	const origin = get(activeServerUrl);
	const key = origin + '|' + channelId;
	if (cache.has(key)) {
		botCommands.set(cache.get(key)!);
		return;
	}
	const token = getAuthToken(origin);
	if (!token || !channelId) {
		botCommands.set([]);
		return;
	}
	try {
		const response = await fetch(`${origin}/api/bot/channel-commands?channelId=${encodeURIComponent(channelId)}`, { headers: { Authorization: `Bearer ${token}` } });
		const body = await response.json().catch(() => null);
		const rows = Array.isArray(body?.commands) ? body.commands.filter((row: BotCommandRow) => row?.name && row?.typed) : [];
		cache.set(key, rows);
		botCommands.set(rows);
	} catch {
		botCommands.set([]);
	}
}

export function matchingBotCommands(input: string, rows: readonly BotCommandRow[]): BotCommandRow[] {
	if (!input.startsWith('/')) return [];
	const typed = input.slice(1).toLowerCase();
	return rows.filter((row) => !typed || row.name.startsWith(typed) || row.typed.slice(1).toLowerCase().startsWith(typed));
}
