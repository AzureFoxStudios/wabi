/**
 * "Let bots change things in this chat" for one DM or group (owner's answer to question 26).
 * The people in the chat decide, the server keeps and enforces it, and everyone in the chat sees
 * a change at once.
 */
import { derived, type Readable } from 'svelte/store';
import { currentUser, socket } from '$lib/socket';
import { activeServerUrl } from '$lib/serverUrl';
import { getAuthToken } from '$lib/authSession';
import { fetchWithTimeout, getApiBase, parseApiJson } from '$lib/api/utils';
import { isGuestAccount } from '$lib/guestAccount';
import { createServerSetting, type ServerSetting } from '$lib/serverSetting';
import { botSwitchHeard, readBotSwitch } from './botSwitch';

const CHANGED = 'conversation-bot-workspace-updated';

async function ask(channelId: string, allowed?: boolean): Promise<boolean | null> {
	const change = allowed !== undefined;
	const response = await fetchWithTimeout(`${getApiBase()}/api/conversation-bot-workspace/${encodeURIComponent(channelId)}`, {
		method: change ? 'PUT' : 'GET',
		headers: { Authorization: `Bearer ${getAuthToken() ?? ''}`, ...(change ? { 'Content-Type': 'application/json' } : {}) },
		...(change ? { body: JSON.stringify({ allowed }) } : {})
	});
	return response.ok ? readBotSwitch(await parseApiJson(response)) : null;
}

type Channel = { id: string; asked: boolean };
type LiveSocket = { on: (event: string, listener: (payload: unknown) => void) => void; off: (event: string, listener: (payload: unknown) => void) => void };

/** The switch of the chat in `chat`; not asked for a guest or a chat without a bot. */
export function createBotSwitch(chat: Readable<Channel>): ServerSetting<boolean> {
	let channelId = '';
	const setting = createServerSetting<boolean>({
		scope: derived([chat, activeServerUrl, currentUser], ([$chat, $server, $user]) => {
			channelId = $chat.id;
			return $chat.asked && $chat.id && $server && $user?.dbUserId && !isGuestAccount($user) ? `${$server}|${$user.dbUserId}|${$chat.id}` : '';
		}),
		load: () => ask(channelId),
		save: (allowed) => ask(channelId, allowed)
	});
	const listen = (payload: unknown) => {
		const allowed = botSwitchHeard(channelId, payload);
		if (allowed !== null) setting.heard(allowed);
	};
	return {
		...setting,
		subscribe(run, invalidate) {
			let bound: LiveSocket | null = null;
			const stopSocket = socket.subscribe((next: LiveSocket | null) => {
				if (next === bound) return;
				bound?.off(CHANGED, listen);
				bound = next ?? null;
				bound?.on(CHANGED, listen);
			});
			const stop = setting.subscribe(run, invalidate);
			return () => {
				stop();
				stopSocket();
				bound?.off(CHANGED, listen);
			};
		}
	};
}
