/**
 * The rooms an owner can tick for a bot, and what the ticks change. No requests here: Bot rooms
 * saves through botRoomAccess.ts, and another screen can use the list with BotRoomList.svelte.
 */
import type { BotRoomAccess, SavedBotRoom } from './botRoomAccess';
import { getChannelTypeLabelKey } from './channelTypes';
import { looksLikePrivateConversationId } from './dm/dmE2eeState';

export type BotRoom = SavedBotRoom & { granted: boolean };
type ChannelSource = { id: string; name: string; type?: string | null };

const PRIVATE_KINDS = new Set(['dm', 'group']);
// Folders hold no content and a reception desk is the welcome board; the other channel panels
// leave both out too. One the bot already has is still listed, so it can be taken away.
const NOT_OFFERED = new Set(['category', 'reception']);

function isPrivate(id: string, type: string): boolean {
	return PRIVATE_KINDS.has(type) || looksLikePrivateConversationId(id);
}

/** The rooms to show: every ordinary room the app has loaded, and every room the bot has (null: none yet). */
export function botRoomList(channels: readonly ChannelSource[], access: BotRoomAccess | null): BotRoom[] {
	const rooms = new Map<string, BotRoom>();
	for (const channel of channels) {
		const type = channel.type || 'text';
		const saved = access?.rooms.get(channel.id);
		if (isPrivate(channel.id, type) || (!saved && NOT_OFFERED.has(type))) continue;
		rooms.set(channel.id, { id: channel.id, name: channel.name, type, granted: Boolean(saved), unprompted: saved?.unprompted ?? false });
	}
	for (const saved of access?.rooms.values() ?? []) {
		if (!rooms.has(saved.id) && !isPrivate(saved.id, saved.type)) rooms.set(saved.id, { ...saved, granted: true });
	}
	return [...rooms.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export type BotRoomGroup = { labelKey: string; rooms: BotRoom[] };

const PROJECTS = 'bot_rooms.kind_projects';
/** Planning and Lore channels are both Projects: cards and a wiki. */
const kindKey = (room: SavedBotRoom) => (room.type === 'planning' || room.type === 'lore' ? PROJECTS : getChannelTypeLabelKey(room.type));

/** A room's name outside its group; a text and a voice room may share one, and then the kind is added. */
export function botRoomLabel(room: SavedBotRoom, rooms: readonly SavedBotRoom[], say: (key: string) => string): string {
	const shared = rooms.some((other) => other.id !== room.id && other.name === room.name);
	return shared ? `#${room.name} (${say(kindKey(room))})` : `#${room.name}`;
}

const GROUP_ORDER = [PROJECTS, 'channel_type.text', 'channel_type.forum', 'channel_type.wiki', 'channel_type.gallery', 'channel_type.voice', 'channel_type.stage'];

export function botRoomGroups(rooms: readonly BotRoom[], search: string): BotRoomGroup[] {
	const wanted = search.trim().replace(/^#/, '').toLowerCase();
	const groups = new Map<string, BotRoom[]>();
	for (const room of rooms) {
		if (wanted && !room.name.toLowerCase().includes(wanted)) continue;
		const labelKey = kindKey(room);
		groups.set(labelKey, [...(groups.get(labelKey) ?? []), room]);
	}
	const place = (key: string) => { const at = GROUP_ORDER.indexOf(key); return at < 0 ? GROUP_ORDER.length : at; };
	return [...groups].map(([labelKey, list]) => ({ labelKey, rooms: list })).sort((a, b) => place(a.labelKey) - place(b.labelKey));
}

/** Unsaved choices by room id; a room that is as saved has no entry. */
export type BotRoomChoices = Record<string, boolean>;

export function chooseRoom(choices: BotRoomChoices, room: BotRoom, allow: boolean): BotRoomChoices {
	const { [room.id]: _previous, ...rest } = choices;
	return allow === room.granted ? rest : { ...rest, [room.id]: allow };
}

export function plannedChanges(rooms: readonly BotRoom[], choices: BotRoomChoices): { add: BotRoom[]; remove: BotRoom[] } {
	return {
		add: rooms.filter((room) => !room.granted && choices[room.id] === true),
		remove: rooms.filter((room) => room.granted && choices[room.id] === false)
	};
}
