/** What an answer about a chat's bot switch says, and which chats have one. */
import { getDmDirectoryKey } from '../dmUserDirectory';
import type { User } from '../socket-types';

/** Only a real true or false counts. */
export function readBotSwitch(answer: unknown): boolean | null {
	const value = (answer as { allowed?: unknown } | null)?.allowed;
	return typeof value === 'boolean' ? value : null;
}

/** The value a live event brings for this chat; null when it is about another one. */
export function botSwitchHeard(channelId: string, payload: unknown): boolean | null {
	return (payload as { channelId?: unknown } | null)?.channelId === channelId ? readBotSwitch(payload) : null;
}

/** True when one of these members (`user-<id>`) is known to be a bot. */
export function hasBotMember(memberIds: readonly string[], people: readonly User[]): boolean {
	return people.some((person) => person.isBot === true && memberIds.includes(getDmDirectoryKey(person)));
}
