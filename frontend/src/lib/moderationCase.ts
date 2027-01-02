import { canManageServer } from './adminNavigation';
import { looksLikePrivateConversationId } from './e2eeChannelPolicy';
import type { Translate } from './i18n/translate';

export type CaseActionKind = 'server_ban' | 'channel_ban' | 'channel_timeout' | 'lift_server_ban' | 'lift_channel_ban' | 'lift_channel_timeout';

const CHOICES: Array<{ kind: CaseActionKind; labelKey: string; adminOnly?: boolean }> = [
	{ kind: 'channel_timeout', labelKey: 'mod.opt_channel_timeout' },
	{ kind: 'channel_ban', labelKey: 'mod.opt_channel_ban' },
	{ kind: 'server_ban', labelKey: 'mod.opt_server_ban', adminOnly: true },
	{ kind: 'lift_channel_timeout', labelKey: 'mod.opt_lift_channel_timeout' },
	{ kind: 'lift_channel_ban', labelKey: 'mod.opt_lift_channel_ban' },
	{ kind: 'lift_server_ban', labelKey: 'mod.opt_lift_server_ban', adminOnly: true }
];

type Room = { id: string; name: string; type?: string };

function isPrivateRoom(channelId: string, rooms: ReadonlyArray<Room>): boolean {
	const type = rooms.find((entry) => entry.id === channelId)?.type;
	return type === 'dm' || type === 'group' || looksLikePrivateConversationId(channelId);
}

/**
 * The actions the server accepts from this role for a report about this room: only admins and the
 * owner ban from the whole server, and room timeouts and bans exist only in community channels.
 */
export function caseActionChoices(role: string | null | undefined, channelId = '', rooms: ReadonlyArray<Room> = []): Array<{ kind: CaseActionKind; labelKey: string }> {
	const isPrivate = isPrivateRoom(channelId, rooms);
	return CHOICES.filter((choice) => choice.adminOnly ? canManageServer(role) : !isPrivate).map(({ kind, labelKey }) => ({ kind, labelKey }));
}

/** What a word filter's report is about. A bot's refused post was never in the room, so its report names no message. */
export function flaggedKeys(messageId: string): { title: string; text: string } {
	return messageId ? { title: 'mod.flagged_message', text: 'mod.no_snapshot' } : { title: 'mod.refused_post', text: 'mod.refused_no_copy' };
}

/** The room a report is about, by name. A room the reader cannot see is said in words, never as an internal id. */
export function reportRoomLabel(channelId: string, rooms: ReadonlyArray<Room>, t: Translate): string {
	const room = rooms.find((entry) => entry.id === channelId);
	if (isPrivateRoom(channelId, rooms)) return t('mod.room_private');
	return room?.name ? `#${room.name}` : t('mod.room_unknown');
}
