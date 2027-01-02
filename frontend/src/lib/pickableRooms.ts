import type { Channel, User } from './socket-types';
import { getDMOtherUser, type UserLookup } from './userLookupStore';

/** What a room is called where somebody picks one to forward or share into. A private chat goes by the other person. */
export function roomName(channel: Channel, me: User | null, lookup: UserLookup): string {
	return (channel.type === 'dm' && getDMOtherUser(channel, me, lookup)?.username) || channel.name;
}
