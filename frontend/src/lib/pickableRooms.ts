/** Rooms something can be put into from somewhere else, by forwarding or sharing, and what they are called. */
import { takesMessages } from './channelGlyph';
import { composerPostingBlocked } from './components/chat/composerPrivacy';
import type { Channel, User } from './socket-types';
import { getDMOtherUser, type UserLookup } from './userLookupStore';

/** A private chat goes by the other person. */
export function roomName(channel: Channel, me: User | null, lookup: UserLookup): string {
	return (channel.type === 'dm' && getDMOtherUser(channel, me, lookup)?.username) || channel.name;
}

/** False where nobody can write, or this person cannot. */
export function canPostIn(channel: Channel, highestRole: string | null | undefined): boolean {
	return takesMessages(channel.type) && !composerPostingBlocked(channel.type, highestRole);
}
