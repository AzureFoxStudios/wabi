/**
 * Which rooms a bot may use (Server Center › Channels › Bot rooms, server owner only).
 *
 * The rules this file keeps:
 * - What the server lists after a save is the truth. A request that answered "ok", failed or
 *   got no answer only explains a difference; it never decides what is shown as saved.
 * - One typed password covers one save: the server takes one step-up for any number of rooms
 *   for two minutes (`owner_bot_operation_stepped_up` in auth_credentials.rs). Removing a bot
 *   from a room needs none.
 * - Nothing is sent once the server, the account or the bot chosen in the panel has changed.
 * - DMs and groups never appear: the people in them decide who joins.
 */
import { getChannelTypeLabelKey } from './channelTypes';
import { looksLikePrivateConversationId } from './dm/dmE2eeState';
import { projectBotHeaders } from './projectAIConnectionHeaders';
import { OwnerProofError, proveOwner, type ProjectAISetupDeps } from './projectAIConnectionSetup';

export type BotRoomDeps = ProjectAISetupDeps & {
	wait: (ms: number) => Promise<void>;
	now: () => number;
};

export type SavedBotRoom = { id: string; name: string; type: string; unprompted: boolean };
export type BotRoomAccess = { rooms: Map<string, SavedBotRoom>; privateChatCount: number };

/** Why a room was not changed, or why the rooms could not be read. Shown as `bot_rooms.r_<reason>`. */
export const BOT_ROOM_REASONS = [
	'passwordExpired', // the two minutes after the password ran out during a long save
	'signIn',
	'owner',
	'missing', // the room or the bot is gone
	'busy', // the server's request limit
	'network', // no answer
	'refused', // any other answer, or a yes that the server's own list does not show
	'notTried' // the save stopped before this room
] as const;
export type BotRoomReason = (typeof BOT_ROOM_REASONS)[number];

/** Why nothing was sent at all. Shown as `bot_rooms.ns_<reason>`. */
export const NOT_SENT_REASONS = ['password', 'signIn', 'busy', 'network', 'refused'] as const;
export type NotSentReason = (typeof NOT_SENT_REASONS)[number];

export type BotRoomFailure = { id: string; wanted: boolean; reason: BotRoomReason };

type Scope = { origin: string; botUserId: number; isCurrent: () => boolean };

export type BotRoomLoad =
	| { kind: 'loaded'; access: BotRoomAccess }
	| { kind: 'failed'; reason: BotRoomReason }
	| { kind: 'stopped' };

export type BotRoomSave =
	/** Read back from the server; `failed` names every room that is not as chosen. */
	| { kind: 'done'; access: BotRoomAccess; failed: BotRoomFailure[] }
	/** Nothing was changed. */
	| { kind: 'notSent'; reason: NotSentReason }
	/** Changes were sent, but what is saved now could not be read. */
	| { kind: 'unread'; reason: BotRoomReason }
	/** The server, account or bot changed under the save; nothing more was sent. */
	| { kind: 'stopped' };

// The server takes about 20 requests at once per route and then 10 a second, and refuses the
// rest before doing anything with them, so waiting and sending again is safe.
const LIMIT_PAUSE_MS = 1000;
const LIMIT_TRIES = 6;
const PROOF_LIFETIME_MS = 120_000;

/** The server's answer to the list route, or null when it is anything else. */
export function readBotRoomAccess(data: unknown, botUserId: number): BotRoomAccess | null {
	const answer = data as { botUserId?: unknown; channels?: unknown; privateChatCount?: unknown } | null;
	if (!answer || answer.botUserId !== botUserId || !Array.isArray(answer.channels) || typeof answer.privateChatCount !== 'number') return null;
	const rooms = new Map<string, SavedBotRoom>();
	for (const entry of answer.channels as { channelId?: unknown; name?: unknown; kind?: unknown; unprompted?: unknown }[]) {
		if (typeof entry?.channelId !== 'string' || !entry.channelId) return null;
		rooms.set(entry.channelId, {
			id: entry.channelId,
			name: typeof entry.name === 'string' && entry.name ? entry.name : entry.channelId,
			type: serverKindToType(entry.kind),
			unprompted: entry.unprompted === true
		});
	}
	return { rooms, privateChatCount: answer.privateChatCount };
}

function serverKindToType(kind: unknown): string {
	const name = typeof kind === 'string' ? kind.toLowerCase() : 'text';
	return name === 'groupdm' ? 'group' : name;
}

type Sent = { status: 'ok'; body: unknown } | { status: 'failed'; reason: BotRoomReason } | { status: 'stopped' };

async function request(scope: Scope, deps: BotRoomDeps, change: { channelId: string; allow: boolean } | null, stepupToken?: string): Promise<Sent> {
	const { origin, botUserId, isCurrent } = scope;
	for (let attempt = 1; ; attempt++) {
		// Costs nothing until the sign-in token is about to expire; a long save can outlive one.
		await deps.refresh(origin).catch(() => false);
		const token = deps.token(origin);
		if (!isCurrent()) return { status: 'stopped' };
		if (!token) return { status: 'failed', reason: 'signIn' };
		const headers = projectBotHeaders('channel-access', token, change?.allow ? stepupToken : undefined);
		let response: Response;
		try {
			response = change
				? await deps.fetch(`${origin}/api/bot/channel-access`, { method: 'POST', headers, body: JSON.stringify({ botUserId, ...change }) })
				: await deps.fetch(`${origin}/api/bot/channel-access?botUserId=${botUserId}`, { method: 'GET', headers });
		} catch {
			return isCurrent() ? { status: 'failed', reason: 'network' } : { status: 'stopped' };
		}
		const body = await response.json().catch(() => null);
		if (!isCurrent()) return { status: 'stopped' };
		if (response.ok) return { status: 'ok', body };
		if (response.status === 429 && attempt < LIMIT_TRIES) {
			await deps.wait(LIMIT_PAUSE_MS);
			continue;
		}
		return { status: 'failed', reason: reasonFor(response.status) };
	}
}

function reasonFor(status: number): BotRoomReason {
	return status === 401 ? 'signIn' : status === 403 ? 'owner' : status === 404 ? 'missing' : status === 429 ? 'busy' : 'refused';
}

export async function loadBotRooms(scope: Scope, deps: BotRoomDeps): Promise<BotRoomLoad> {
	const answer = await request(scope, deps, null);
	if (answer.status === 'stopped') return { kind: 'stopped' };
	if (answer.status === 'failed') return { kind: 'failed', reason: answer.reason };
	const access = readBotRoomAccess(answer.body, scope.botUserId);
	return access ? { kind: 'loaded', access } : { kind: 'failed', reason: 'refused' };
}

export async function saveBotRooms(
	input: Scope & { add: string[]; remove: string[]; password: string },
	deps: BotRoomDeps
): Promise<BotRoomSave> {
	const { origin, isCurrent } = input;
	let stepupToken: string | undefined;
	if (input.add.length) {
		// The password comes before everything, removals too: a wrong one must change nothing.
		try {
			stepupToken = (await proveOwner({ origin, password: input.password, isCurrent }, deps)).stepupToken;
		} catch (cause) {
			if (!isCurrent() || (cause instanceof OwnerProofError && cause.reason === 'changed')) return { kind: 'stopped' };
			if (cause instanceof OwnerProofError) return { kind: 'notSent', reason: cause.reason === 'password' ? 'password' : 'signIn' };
			const status = (cause as { status?: unknown })?.status;
			return { kind: 'notSent', reason: status === 429 ? 'busy' : typeof status === 'number' ? 'refused' : 'network' };
		}
	} else if (isCurrent() && !deps.token(origin)) {
		return { kind: 'notSent', reason: 'signIn' };
	}
	const provenAt = deps.now();

	// Removals first: if the save is cut short, the bot is left with fewer rooms, not more.
	const changes = [
		...input.remove.map((channelId) => ({ channelId, allow: false })),
		...input.add.map((channelId) => ({ channelId, allow: true }))
	];
	const reasons = new Map<string, BotRoomReason>();
	let unanswered = 0;
	for (const [index, change] of changes.entries()) {
		const answer = await request(input, deps, change, stepupToken);
		if (answer.status === 'stopped') return { kind: 'stopped' };
		if (answer.status === 'ok') { unanswered = 0; continue; }
		const expired = answer.reason === 'signIn' && change.allow && deps.now() - provenAt >= PROOF_LIFETIME_MS - 5000;
		reasons.set(change.channelId, expired ? 'passwordExpired' : answer.reason);
		// No later room can succeed without a sign-in or as a non-owner. A lost request may be a
		// one-off; two in a row (or a limit that never lifts) mean the rest would wait for nothing.
		unanswered = answer.reason === 'network' || answer.reason === 'busy' ? unanswered + 1 : 0;
		if (answer.reason === 'signIn' || answer.reason === 'owner' || unanswered === 2) {
			for (const rest of changes.slice(index + 1)) reasons.set(rest.channelId, 'notTried');
			break;
		}
	}

	const saved = await loadBotRooms(input, deps);
	if (saved.kind === 'stopped') return saved;
	if (saved.kind === 'failed') return { kind: 'unread', reason: saved.reason };
	const failed = changes
		.filter(({ channelId, allow }) => saved.access.rooms.has(channelId) !== allow)
		.map(({ channelId, allow }) => ({ id: channelId, wanted: allow, reason: reasons.get(channelId) ?? 'refused' as const }));
	return { kind: 'done', access: saved.access, failed };
}

export type BotRoom = SavedBotRoom & { granted: boolean };
type ChannelSource = { id: string; name: string; type?: string | null };

const PRIVATE_KINDS = new Set(['dm', 'group']);
// Folders hold no content and a reception desk is the welcome board; the other channel panels
// leave both out too. One the bot already has is still listed, so it can be taken away.
const NOT_OFFERED = new Set(['category', 'reception']);

function isPrivate(id: string, type: string): boolean {
	return PRIVATE_KINDS.has(type) || looksLikePrivateConversationId(id);
}

/** The rooms to show: every ordinary room the app has loaded, and every room the bot has. */
export function botRoomList(channels: readonly ChannelSource[], access: BotRoomAccess): BotRoom[] {
	const rooms = new Map<string, BotRoom>();
	for (const channel of channels) {
		const type = channel.type || 'text';
		const saved = access.rooms.get(channel.id);
		if (isPrivate(channel.id, type) || (!saved && NOT_OFFERED.has(type))) continue;
		rooms.set(channel.id, { id: channel.id, name: channel.name, type, granted: Boolean(saved), unprompted: saved?.unprompted ?? false });
	}
	for (const saved of access.rooms.values()) {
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

export type BotAccount = { id: number; name: string };
type RosterEntry = { username: string; dbUserId?: number | null; isBot?: boolean };

/** Bot accounts from the member lists, plus bots made since those lists were loaded. */
export function botAccounts(rosters: readonly (readonly RosterEntry[])[], made: readonly BotAccount[]): BotAccount[] {
	const bots = new Map<number, BotAccount>();
	for (const user of rosters.flat()) if (user.isBot === true && user.dbUserId) bots.set(user.dbUserId, { id: user.dbUserId, name: user.username });
	for (const bot of made) if (!bots.has(bot.id)) bots.set(bot.id, { id: bot.id, name: bot.name });
	return [...bots.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
}
