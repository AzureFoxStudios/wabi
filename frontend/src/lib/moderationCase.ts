import { canManageServer } from './adminNavigation';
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

/** The actions the server accepts from this role: only admins and the owner ban from the whole server. */
export function caseActionChoices(role: string | null | undefined): Array<{ kind: CaseActionKind; labelKey: string }> {
	return CHOICES.filter((choice) => !choice.adminOnly || canManageServer(role)).map(({ kind, labelKey }) => ({ kind, labelKey }));
}

/** The room a report is about, by name. A room the reader cannot see is said in words, never as an internal id. */
export function reportRoomLabel(channelId: string, rooms: ReadonlyArray<{ id: string; name: string; type?: string }>, t: Translate): string {
	const room = rooms.find((entry) => entry.id === channelId);
	if (room?.type === 'dm' || room?.type === 'group' || channelId.startsWith('dm-')) return t('mod.room_private');
	return room?.name ? `#${room.name}` : t('mod.room_unknown');
}
