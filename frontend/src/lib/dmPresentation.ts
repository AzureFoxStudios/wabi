import { getDmIdentityCandidates, normalizeDmIdentityId, userMatchesIdentity } from './dmConversations';
import type { Translate } from './i18n/translate';
import { latestNews } from './historyWindow';
import { isOwnMessage } from './messageDelivery';
import { quotedWords, quoteState } from './messageQuote';
import type { Channel, Message, User } from './socket-types';

export type DmPresence = 'active' | 'away' | 'busy' | 'offline' | 'unavailable';

/** The full member directory is not a presence source; only live socket users are. */
export function livePresenceForUser(user: User | null | undefined, liveUsers: User[], connected: boolean): DmPresence {
	if (!user || !connected) return 'unavailable';
	const identities = getDmIdentityCandidates(user);
	const matches = liveUsers.filter((candidate) =>
		[...identities].some((identity) => userMatchesIdentity(candidate, identity))
	);
	if (matches.some((candidate) => candidate.status === 'active')) return 'active';
	if (matches.some((candidate) => candidate.status === 'away')) return 'away';
	if (matches.some((candidate) => candidate.status === 'busy')) return 'busy';
	return 'offline';
}

export function groupRecipientSummary(channel: Channel | null | undefined, self: User | null | undefined, directory: User[]): string {
	if (!channel || channel.type !== 'group') return '';
	const members = channel.members?.length
		? channel.members
		: (channel.memberUsers || []).map((member) => member.id);
	const others = [...new Set(members.filter((memberId) => !self || !userMatchesIdentity(self, memberId)).map(normalizeDmIdentityId))];
	const candidates = [...(channel.memberUsers || []), ...directory];
	const names = others
		.map((memberId) => candidates.find((candidate) => userMatchesIdentity(candidate, memberId))?.username?.trim())
		.filter((name): name is string => Boolean(name));
	if (names.length === 0) return others.length ? `${others.length} other ${others.length === 1 ? 'member' : 'members'}` : '';
	const shown = names.slice(0, 3);
	const remaining = others.length - shown.length;
	return `${shown.join(', ')}${remaining > 0 ? ` +${remaining} more` : ''}`;
}

export function missingDeviceParticipantNames(userIds: number[], directory: User[]): string[] {
	return userIds
		.map((userId) => directory.find((user) => userMatchesIdentity(user, `user-${userId}`))?.username?.trim())
		.filter((name): name is string => Boolean(name));
}

export function missingDeviceParticipantLabel(userIds: number[], directory: User[]): string {
	const names = missingDeviceParticipantNames(userIds, directory);
	const unnamed = userIds.length - names.length;
	const parts = [...names];
	if (unnamed > 0) parts.push(`${unnamed} other ${unnamed === 1 ? 'participant' : 'participants'}`);
	return parts.join(', ');
}

/**
 * The last message of a conversation in a few words, for both lists of conversations. `messages` is
 * what this device has already: nothing is asked for here. An encrypted message shows its words once
 * this device has opened it, and until then what to do, or that this device has no key for it. With
 * `hideEncrypted` its words stay out of the list even then.
 */
export function lastMessageWords(
	messages: readonly Message[] | undefined,
	channel: Pick<Channel, 'forceSpoiler'>,
	self: User | null | undefined,
	isCovered: Parameters<typeof quoteState>[1],
	t: Translate,
	{ hideEncrypted = false } = {}
): string {
	if (!messages) return t('dm_hub.open_to_load');
	const last = latestNews(messages);
	if (!last) return t('dm_hub.no_messages');
	const state = quoteState(last, isCovered, channel.forceSpoiler === true);
	if (last.e2eeUnreadable === 'no-key') return t('dm_hub.no_key');
	if (state === 'sealed' || last.e2eeUnreadable || (hideEncrypted && last.encrypted)) return t('dm_hub.open_to_read');
	const body = state === 'covered' ? t('gallery.spoiler') : wordsOf(last, t);
	return isOwnMessage(last, self ?? null) ? t('dm.you_prefix', { values: { body } }) : body;
}

function wordsOf(message: Message, t: Translate): string {
	// The text of these is written by the app that sent them, in English.
	if (message.type === 'file') {
		const count = message.files?.length ?? 0;
		return count > 1 ? t('lore_channel.files_many', { values: { count } }) : message.files?.[0]?.fileName || message.fileName || t('dm_hub.file_placeholder');
	}
	if (message.type === 'gif') return 'GIF';
	if (message.type === 'emoji') return t('dm_hub.emoji_placeholder');
	return quotedWords(message.text).replace(/\s+/g, ' ').trim() || t('dm_hub.message_fallback');
}

/** What a row says to somebody who hears the list, beyond the words they see: read right after the name. */
export function conversationFacts(row: { isGroup: boolean; presence: DmPresence; unread: number; pinned: boolean }, t: Translate): string[] {
	const presence = { active: 'dm_hub.a11y_online', away: 'user.status.away', busy: 'profile_settings.presence_busy', offline: '', unavailable: '' }[row.presence];
	return [
		row.isGroup ? t('dm_hub.a11y_group') : '',
		presence ? t(presence) : '',
		row.unread ? t('dm_hub.a11y_unread', { values: { count: row.unread } }) : '',
		row.pinned ? t('dm.pinned') : ''
	].filter(Boolean);
}

/** The second line of a row in the side panel, and the whole row for somebody who hears it. */
export function conversationRowWords(
	row: Parameters<typeof conversationFacts>[0] & { name: string; memberCount: number; preview: string },
	t: Translate
): { preview: string; ariaLabel: string } {
	return {
		preview: row.isGroup && row.memberCount ? `${t('dmconv.n_members', { values: { count: row.memberCount } })} · ${row.preview}` : row.preview,
		ariaLabel: [row.name, ...conversationFacts(row, t), row.preview].filter(Boolean).join(', ')
	};
}
