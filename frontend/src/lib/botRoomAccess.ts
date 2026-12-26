/**
 * Which rooms a bot may use (Server Center › AI › Bot rooms, server owner only).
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
import { passwordWaitOf } from './passwordWait';

export type BotRoomDeps = {
	/** Renews the sign-in token when it is about to expire; false when it could not. */
	refresh: (origin: string) => Promise<boolean>;
	token: (origin: string) => string | null;
	stepup: (origin: string, accessToken: string, password: string) => Promise<string>;
	fetch: (url: string, init: RequestInit) => Promise<Response>;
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
	'humanSpace', // the room is a human space, which no bot may be let into
	'marksUnread', // the server cannot read which rooms are human spaces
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
	| { kind: 'notSent'; reason: NotSentReason; wait?: string }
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

async function request(scope: Scope, deps: BotRoomDeps, change: { channelId: string; allow: boolean } | null, stepupToken?: string, route = 'channel-access'): Promise<Sent> {
	const { origin, botUserId, isCurrent } = scope;
	for (let attempt = 1; ; attempt++) {
		// Costs nothing until the sign-in token is about to expire; a long save can outlive one.
		await deps.refresh(origin).catch(() => false);
		const token = deps.token(origin);
		if (!isCurrent()) return { status: 'stopped' };
		if (!token) return { status: 'failed', reason: 'signIn' };
		const headers: Record<string, string> = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
		if (change?.allow && stepupToken) headers['X-Stepup-Token'] = stepupToken;
		let response: Response;
		try {
			response = change
				? await deps.fetch(`${origin}/api/bot/${route}`, { method: 'POST', headers, body: JSON.stringify({ botUserId, ...change }) })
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
		return { status: 'failed', reason: reasonFor(response.status, body) };
	}
}

/** How the server's refusals about human spaces begin (`set_bot_channel_access` in api/bots.rs). */
const HUMAN_SPACE_REFUSALS: [string, BotRoomReason][] = [
	['This is a human space;', 'humanSpace'],
	['The human space settings cannot be read', 'marksUnread']
];

function reasonFor(status: number, body: unknown): BotRoomReason {
	const error = (body as { error?: unknown } | null)?.error;
	const known = status === 400 || status === 409 ? HUMAN_SPACE_REFUSALS.find(([start]) => typeof error === 'string' && error.startsWith(start)) : undefined;
	if (known) return known[1];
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
		// Renew the sign-in token first: only a 401 to a fresh one can mean the password.
		const refreshed = await deps.refresh(origin).catch(() => false);
		const token = deps.token(origin);
		if (!isCurrent()) return { kind: 'stopped' };
		if (!token) return { kind: 'notSent', reason: 'signIn' };
		try {
			stepupToken = await deps.stepup(origin, token, input.password);
		} catch (cause) {
			if (!isCurrent()) return { kind: 'stopped' };
			const status = (cause as { status?: unknown })?.status;
			// Too many wrong passwords: the sentence with the wait, ready to show.
			const wait = passwordWaitOf(cause);
			if (wait) return { kind: 'notSent', reason: 'busy', wait };
			if (status === 401) return { kind: 'notSent', reason: refreshed ? 'password' : 'signIn' };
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

/** Let the bot post in one of its rooms without being called, or no longer. The server asks for no password here. */
export async function saveUnprompted(input: Scope & { channelId: string; allow: boolean }, deps: BotRoomDeps): Promise<BotRoomSave> {
	const { channelId, allow } = input;
	const answer = await request(input, deps, { channelId, allow }, undefined, 'unprompted');
	if (answer.status === 'stopped') return { kind: 'stopped' };
	const saved = await loadBotRooms(input, deps);
	if (saved.kind === 'stopped') return saved;
	if (saved.kind === 'failed') return { kind: 'unread', reason: saved.reason };
	const asChosen = (saved.access.rooms.get(channelId)?.unprompted ?? false) === allow;
	return { kind: 'done', access: saved.access, failed: asChosen ? [] : [{ id: channelId, wanted: allow, reason: answer.status === 'failed' ? answer.reason : 'refused' }] };
}

export type BotAccount = { id: number; name: string };
type RosterEntry = { username: string; dbUserId?: number | null; isBot?: boolean };

/** Bot accounts from the member lists. */
export function botAccounts(rosters: readonly (readonly RosterEntry[])[]): BotAccount[] {
	const bots = new Map<number, BotAccount>();
	for (const user of rosters.flat()) if (user.isBot === true && user.dbUserId) bots.set(user.dbUserId, { id: user.dbUserId, name: user.username });
	return [...bots.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
}
