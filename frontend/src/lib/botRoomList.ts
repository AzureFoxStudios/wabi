/**
 * The rooms an owner can give an AI, what it may do in each, and what the choices change. No
 * requests here: the settings of an AI save through botRoomAccess.ts, and the form that connects
 * a new one uses the same list, BotRoomList.svelte.
 */
import { isMore, type BotRoomAccess, type Rights, type RoomChange, type SavedBotRoom } from './botRoomAccess';
import { getChannelTypeLabelKey } from './channelTypes';
import { looksLikePrivateConversationId } from './e2eeChannelPolicy';

export type BotRoom = SavedBotRoom;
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
		rooms.set(channel.id, { id: channel.id, name: channel.name, type, rights: saved?.rights ?? 'none' });
	}
	for (const saved of access?.rooms.values() ?? []) {
		if (!rooms.has(saved.id) && !isPrivate(saved.id, saved.type)) rooms.set(saved.id, saved);
	}
	return [...rooms.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export type BotRoomGroup = { labelKey: string; rooms: BotRoom[] };

const PROJECTS = 'bot_rooms.kind_projects';
type NamedRoom = Pick<SavedBotRoom, 'id' | 'name' | 'type'>;
/** Planning and Lore channels are both Projects: cards and a wiki. */
const kindKey = (room: NamedRoom) => (room.type === 'planning' || room.type === 'lore' ? PROJECTS : getChannelTypeLabelKey(room.type));

/** A room's name outside its group; a text and a voice room may share one, and then the kind is added. */
export function botRoomLabel(room: NamedRoom, rooms: readonly NamedRoom[], say: (key: string) => string): string {
	const shared = rooms.some((other) => other.id !== room.id && other.name === room.name);
	return shared ? `#${room.name} (${say(kindKey(room))})` : `#${room.name}`;
}

const GROUP_ORDER = [PROJECTS, 'channel_type.announcement', 'channel_type.text', 'channel_type.forum', 'channel_type.wiki', 'channel_type.gallery', 'channel_type.voice', 'channel_type.stage'];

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

/**
 * What can be chosen in this kind of room; the server refuses the rest (`refuse_impossible` in
 * api/ai_list.rs). In a voice room staff mute people, and that is not mixed with read only. In an
 * announcement channel an AI posts when its person tells it to, and a member's own AI never.
 */
export function rightsFor(type: string, ofAMember = false): Rights[] {
	if (type === 'voice') return ['none', 'answer', 'unasked'];
	if (type === 'announcement') return ofAMember ? ['none', 'read'] : ['none', 'read', 'answer'];
	return ['none', 'read', 'answer', 'unasked'];
}

/**
 * What "all channels" gives this one. Never more than was chosen: a voice room cannot be read only,
 * so it is left out then. And posting announcements is only ever picked channel by channel.
 */
export function rightsInAll(room: BotRoom, wanted: Rights): Rights {
	if (room.type === 'announcement') return isMore(wanted, 'read') ? 'read' : wanted;
	return rightsFor(room.type).includes(wanted) ? wanted : 'none';
}

/** Unsaved choices by room id; a room that is as saved has no entry. */
export type BotRoomChoices = Record<string, Rights>;

export const chosen = (room: BotRoom, choices: BotRoomChoices): Rights => choices[room.id] ?? room.rights;

export function chooseRoom(choices: BotRoomChoices, room: BotRoom, rights: Rights): BotRoomChoices {
	const { [room.id]: _previous, ...rest } = choices;
	return rights === room.rights ? rest : { ...rest, [room.id]: rights };
}

export const chooseAll = (rooms: readonly BotRoom[], rights: Rights): BotRoomChoices =>
	rooms.reduce<BotRoomChoices>((choices, room) => chooseRoom(choices, room, rightsInAll(room, rights)), {});

/** The one choice that all rooms have, or null when they differ. */
export function sameInAll(rooms: readonly BotRoom[], choices: BotRoomChoices): Rights | null {
	return (['none', 'read', 'answer', 'unasked'] as const).find((rights) => rooms.every((room) => chosen(room, choices) === rightsInAll(room, rights))) ?? null;
}

export const plannedChanges = (rooms: readonly BotRoom[], choices: BotRoomChoices): RoomChange[] =>
	rooms.filter((room) => chosen(room, choices) !== room.rights).map((room) => ({ id: room.id, from: room.rights, to: choices[room.id] }));
