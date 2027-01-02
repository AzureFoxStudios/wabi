/**
 * Ordinary bots and addresses that post (Server Center › AI and bots): what the owner makes, and
 * gets to see once. A bot is a program with a key. An address is a bot without one, which may post
 * in one channel; whoever has it can use it. Name, channels and ending are the same as for an AI
 * (aiList.ts, botRoomAccess.ts).
 */
import { prove, type AiSetupText } from './aiConnections';
import { parseServerAiSpaces } from './aiSpaceChoice';
import { saveBotRooms, type BotRoomDeps, type BotRoomFailure, type BotRoomSave, type RoomChange } from './botRoomAccess';
import { isLiveRoom } from './channelTypes';
import type { Channel } from './socket-types';

export type Place = { origin: string; isCurrent: () => boolean };
/** Both as they are copied. */
export type NewAddress = { address: string; github: string };
/** What the owner sees only right after making it, and what of it did not reach the server. */
export type JustMade = {
	id: number;
	/** Channels that were chosen and not saved. Null: none reached the server. */
	missed: BotRoomFailure[] | null;
	humanLeftOut: boolean;
	pictureMissed?: boolean;
	key?: string;
	/** `keyMadeAt` of the key this one replaced: a list that still has it says nothing about the new one. */
	replaced?: number | null;
	address?: NewAddress;
};

type Proven = { token: string; proof?: string };

async function ask(origin: string, path: string, body: object, { token, proof }: Proven, deps: BotRoomDeps, text: AiSetupText): Promise<Record<string, unknown>> {
	const response = await deps.fetch(`${origin}/api/bot/${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(proof ? { 'X-Stepup-Token': proof } : {}) },
		body: JSON.stringify(body)
	});
	const answer = await response.json().catch(() => null);
	if (!response.ok) throw new Error(response.status === 401 ? text.signIn : typeof answer?.error === 'string' ? answer.error : text.setup);
	return answer ?? {};
}

/** For what needs no password. */
async function signedIn(origin: string, deps: BotRoomDeps, text: AiSetupText): Promise<Proven> {
	await deps.refresh(origin).catch(() => false);
	const token = deps.token(origin);
	if (!token) throw new Error(text.signIn);
	return { token };
}

const whole = (origin: string, made: Record<string, unknown>): NewAddress => ({ address: origin + made.address, github: origin + made.github });

type Wanted = { name: string; picture: string | null; password: string };

/**
 * The one typed password covers the bot and its channels. Once the bot is there its key is on its
 * way to the owner, and only this once: what goes wrong after that is told beside the key.
 */
export async function makeBot(place: Place, wanted: Wanted & { rooms: RoomChange[] }, deps: BotRoomDeps, text: AiSetupText): Promise<{ id: number; key: string; pictureMissed: boolean; rooms: BotRoomSave | null }> {
	const proven = await prove({ origin: place.origin, password: wanted.password }, deps, text);
	const made = await ask(place.origin, 'create', { username: wanted.name }, proven, deps, text);
	const id = Number(made.botUserId);
	const pictureMissed = wanted.picture !== null && !(await setPicture(place, id, wanted.picture, deps, text).then(() => true, () => false));
	const rooms = wanted.rooms.length && place.isCurrent()
		? await saveBotRooms({ ...place, botUserId: id, changes: wanted.rooms, password: '' }, { ...deps, stepup: async () => proven.proof })
		: null;
	return { id, key: String(made.botToken), pictureMissed, rooms };
}

export async function makeAddress(place: Place, wanted: Wanted & { room: string }, deps: BotRoomDeps, text: AiSetupText): Promise<{ id: number; address: NewAddress }> {
	const proven = await prove({ origin: place.origin, password: wanted.password }, deps, text);
	const made = await ask(place.origin, 'addresses', { username: wanted.name, channelId: wanted.room, ...(wanted.picture ? { picture: wanted.picture } : {}) }, proven, deps, text);
	return { id: Number(made.botUserId), address: whole(place.origin, made) };
}

/** Human spaces, channels for whoever has a role, and channels for staff. */
export type ClosedRooms = ReadonlyMap<string, 'human' | 'role' | 'staff'>;

/**
 * No bot may enter a human space, and a bot has no rank and a new one has no role. So it cannot work in
 * these, and neither can an address (`refuse_human_space` and `refuse_where_no_bot_works` in api/bots.rs).
 * Null when nobody can tell which they are.
 */
export async function closedRooms(place: Place, deps: BotRoomDeps): Promise<ClosedRooms | null> {
	await deps.refresh(place.origin).catch(() => false);
	const token = deps.token(place.origin);
	if (!token) return null;
	try {
		const read = async (path: string) => {
			const response = await deps.fetch(`${place.origin}/api/server-center/${path}`, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
			return response.ok ? await response.json() : {};
		};
		const [{ minRoles, roleIds }, marks] = await Promise.all([read('channel-gates'), read('ai-spaces')]);
		const spaces = parseServerAiSpaces(marks);
		if (typeof minRoles !== 'object' || typeof roleIds !== 'object' || !minRoles || !roleIds || spaces.state !== 'ready') return null;
		const human = Object.keys(spaces.rooms).filter((room) => spaces.rooms[room].effective === 'human');
		const staff = Object.keys(minRoles).filter((room) => minRoles[room] === 'moderator' || minRoles[room] === 'admin');
		const role = Object.keys(roleIds).filter((room) => roleIds[room]?.length);
		return new Map([...human.map((room) => [room, 'human'] as const), ...role.map((room) => [room, 'role'] as const), ...staff.map((room) => [room, 'staff'] as const)]);
	} catch { return null; }
}

/**
 * Why no new bot can work in this channel, or null. A voice room is closed with the voice rooms around it.
 * A Project keeps its cards, its wiki and its files when its chat is Live; an address has only the chat.
 */
export function closedToBots(
	room: Pick<Channel, 'id' | 'type' | 'parentId' | 'autoDeleteAfter'>, rooms: readonly Pick<Channel, 'id' | 'type' | 'parentId'>[],
	closed: ClosedRooms | null | undefined, address = false
): 'human' | 'role' | 'staff' | 'live' | null {
	const around = [room.id];
	let inner: Pick<Channel, 'type' | 'parentId'> | undefined = room;
	while (inner?.type === 'voice') {
		const outer = rooms.find((other) => other.id === inner?.parentId);
		if (outer?.type !== 'voice' || around.includes(outer.id)) break;
		around.push(outer.id);
		inner = outer;
	}
	const why = around.map((id) => closed?.get(id));
	if (why.includes('staff')) return 'staff';
	const kind: string = room.type ?? 'text';
	if (isLiveRoom(room) && (address || (kind !== 'planning' && kind !== 'lore'))) return 'live';
	return why.find(Boolean) ?? null;
}

/** Whether the program with the key that was made just now is here. */
export const isHere = (bot: { keyMadeAt: number | null; keyUsed: boolean }, made: JustMade): boolean =>
	bot.keyUsed && bot.keyMadeAt !== (made.replaced ?? null);

/** The old key is dead at once. */
export async function newKey(place: Place, id: number, password: string, deps: BotRoomDeps, text: AiSetupText): Promise<string> {
	return String((await ask(place.origin, 'rotate', { botUserId: id }, await prove({ origin: place.origin, password }, deps, text), deps, text)).botToken);
}

/** The old address is dead at once. */
export async function newAddress(place: Place, id: number, password: string, deps: BotRoomDeps, text: AiSetupText): Promise<NewAddress> {
	return whole(place.origin, await ask(place.origin, 'addresses/renew', { botUserId: id }, await prove({ origin: place.origin, password }, deps, text), deps, text));
}

/** One message from the server itself, the way a post would come. */
export async function tryAddress(place: Place, id: number, deps: BotRoomDeps, text: AiSetupText): Promise<void> {
	await ask(place.origin, 'addresses/try', { botUserId: id }, await signedIn(place.origin, deps, text), deps, text);
}

export async function setPicture(place: Place, id: number, picture: string, deps: BotRoomDeps, text: AiSetupText): Promise<void> {
	await ask(place.origin, 'picture', { botUserId: id, picture }, await signedIn(place.origin, deps, text), deps, text);
}
