import type { Channel } from './socket-types';
import { isLiveRetention } from '../../../shared/messageRetention.js';

export type RoutedChannelType = 'forum' | 'gallery' | 'wiki' | 'stage' | 'lore' | 'planning';
export type ChannelType = NonNullable<Channel['type']> | RoutedChannelType | 'reception';

const ROUTED_CHANNEL_TYPES = new Set<string>(['forum', 'gallery', 'wiki', 'stage', 'lore', 'planning']);

export function isRoutedChannelType(type: string | null | undefined): type is RoutedChannelType {
	return Boolean(type && ROUTED_CHANNEL_TYPES.has(type));
}

export function getChannelTypeLabelKey(type: string | null | undefined): string {
	switch (type) {
		case 'thread_public':
		case 'thread_private':
			return 'channel_type.thread';
		case 'lore':
			return 'channel_type.project';
		case 'dm':
		case 'group':
		case 'voice':
		case 'public':
		case 'announcement':
		case 'forum':
		case 'gallery':
		case 'wiki':
		case 'stage':
		case 'planning':
		case 'reception':
			return 'channel_type.' + type;
		default:
			return 'channel_type.text';
	}
}

export function getChannelTypeIcon(type: string | null | undefined): string {
	switch (type) {
		case 'dm':
			return 'DM';
		case 'group':
			return 'GR';
		case 'voice':
			return 'VC';
		case 'forum':
			return 'FO';
		case 'gallery':
			return 'GA';
		case 'wiki':
			return 'WI';
		case 'stage':
			return 'ST';
		case 'lore':
			return 'LO';
		case 'planning':
			return 'PL';
		case 'thread_public':
		case 'thread_private':
			return 'TH';
		default:
			return '#';
	}
}

export function isServerScopedChannel(channel: Channel): boolean {
	return channel.type !== 'dm';
}

export function isTextLikeChannelType(type: string | null | undefined): boolean {
	return !isRoutedChannelType(type) && type !== 'voice' && type !== 'stage';
}

/** Community rooms with a message box. */
export const holdsChat = (room: Channel): boolean => isTextLikeChannelType(room.type) && !['dm', 'group', 'category', 'reception'].includes(room.type ?? '');

/**
 * A community room set to Live. Nothing that is said there is kept, so it has a door: this device hears of it, and
 * holds what is said, only while somebody here has gone in (historyRuns.ts). A private chat has a time of its own and no door.
 */
export const isLiveRoom = (room: Pick<Channel, 'type' | 'autoDeleteAfter'> | null | undefined): boolean =>
	Boolean(room) && room!.type !== 'dm' && room!.type !== 'group' && isLiveRetention(room!.autoDeleteAfter);

/**
 * The room somebody lands in when none was chosen: a new device, or the room they were in went away.
 * A room to talk in comes first; the first of the list can be a voice room, a folder or a private chat.
 */
export function landingRoom(rooms: Channel[]): string {
	const chat = rooms.filter(holdsChat).sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
	return (rooms.find((room) => room.id === 'general') ?? chat.find((room) => room.name === 'general') ?? chat[0]
		?? rooms.find((room) => !['dm', 'group', 'category'].includes(room.type ?? '')) ?? rooms[0])?.id ?? '';
}
