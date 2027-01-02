/**
 * What an AI may do in which room (Server Center › AI and bots, the … of an AI; server owner only).
 *
 * The rules this file keeps:
 * - What the server lists after a save is the truth. A request that answered "ok", failed or
 *   got no answer only explains a difference; it never decides what is shown as saved.
 * - One typed password covers one save: the server takes one step-up for any number of rooms
 *   for two minutes (`owner_bot_operation_stepped_up` in auth_credentials.rs). Taking away
 *   needs none.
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

/** What an AI may do in a room, least first, as `POST /api/bot/ais/rights` says it. */
export const RIGHTS = ['none', 'read', 'answer', 'unasked'] as const;
export type Rights = (typeof RIGHTS)[number];
export const isMore = (next: Rights, now: Rights): boolean => RIGHTS.indexOf(next) > RIGHTS.indexOf(now);

export type SavedBotRoom = { id: string; name: string; type: string; rights: Rights };
export type RoomChange = { id: string; from: Rights; to: Rights };
export type BotRoomAccess = { rooms: Map<string, SavedBotRoom>; privateChatCount: number };

/** Why a room was not changed, or why the rooms could not be read. Shown as `bot_rooms.r_<reason>`. */
export const BOT_ROOM_REASONS = [
	'passwordExpired', // the two minutes after the password ran out during a long save
	'signIn',
	'owner',
	'missing', // the room or the bot is gone
	'humanSpace', // the room is a human space, which no bot may be let into
	'marksUnread', // the server cannot read which rooms are human spaces
	'noBots', // for staff, for a role the bot does not have, or Live
	'busy', // the server's request limit
	'network', // no answer
	'refused', // any other answer, or a yes that the server's own list does not show
	'notTried' // the save stopped before this room
] as const;
export type BotRoomReason = (typeof BOT_ROOM_REASONS)[number];

/** Why nothing was sent at all. Shown as `bot_rooms.ns_<reason>`. */
export const NOT_SENT_REASONS = ['password', 'signIn', 'busy', 'network', 'refused'] as const;
export type NotSentReason = (typeof NOT_SENT_REASONS)[number];

export type BotRoomFailure = { id: string; wanted: Rights; reason: BotRoomReason };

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
	for (const entry of answer.channels as { channelId?: unknown; name?: unknown; kind?: unknown; rights?: unknown }[]) {
		if (typeof entry?.channelId !== 'string' || !entry.channelId || !RIGHTS.includes(entry.rights as Rights)) return null;
		rooms.set(entry.channelId, {
			id: entry.channelId,
			name: typeof entry.name === 'string' && entry.name ? entry.name : entry.channelId,
			type: serverKindToType(entry.kind),
			rights: entry.rights as Rights
		});
	}
	return { rooms, privateChatCount: answer.privateChatCount };
}

function serverKindToType(kind: unknown): string {
	const name = typeof kind === 'string' ? kind.toLowerCase() : 'text';
	return name === 'groupdm' ? 'group' : name;
}

type Sent = { status: 'ok'; body: unknown } | { status: 'failed'; reason: BotRoomReason } | { status: 'stopped' };

async function request(scope: Scope, deps: BotRoomDeps, change: RoomChange | null, stepupToken?: string): Promise<Sent> {
	const { origin, botUserId, isCurrent } = scope;
	for (let attempt = 1; ; attempt++) {
		// Costs nothing until the sign-in token is about to expire; a long save can outlive one.
		await deps.refresh(origin).catch(() => false);
		const token = deps.token(origin);
		if (!isCurrent()) return { status: 'stopped' };
		if (!token) return { status: 'failed', reason: 'signIn' };
		const headers: Record<string, string> = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
		if (change && isMore(change.to, change.from) && stepupToken) headers['X-Stepup-Token'] = stepupToken;
		let response: Response;
		try {
			response = change
				? await deps.fetch(`${origin}/api/bot/ais/rights`, { method: 'POST', headers, body: JSON.stringify({ botUserId, channelId: change.id, rights: change.to }) })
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

/** How the server's refusals of a channel begin (`refuse_human_space` and `refuse_where_no_bot_works` in api/bots.rs). */
const ROOM_REFUSALS: [string, BotRoomReason][] = [
	['This is a human space;', 'humanSpace'],
	['The human space settings cannot be read', 'marksUnread'],
	['Bots and addresses cannot work in', 'noBots']
];

function reasonFor(status: number, body: unknown): BotRoomReason {
	const error = (body as { error?: unknown } | null)?.error;
	const known = status === 400 || status === 409 ? ROOM_REFUSALS.find(([start]) => typeof error === 'string' && error.startsWith(start)) : undefined;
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

/**
 * What of the channels chosen for a new one is not there. Null: none of them reached the server. With
 * every channel chosen, human spaces are left out as expected and are no problem to report.
 */
export function notGiven(save: BotRoomSave | null, everything: boolean): { missed: BotRoomFailure[] | null; humanLeftOut: boolean } {
	if (save && save.kind !== 'done') return { missed: null, humanLeftOut: false };
	const failed = save?.kind === 'done' ? save.failed : [], human = failed.filter((room) => everything && room.reason === 'humanSpace');
	return { missed: failed.filter((room) => !human.includes(room)), humanLeftOut: human.length > 0 };
}

export async function saveBotRooms(
	input: Scope & { changes: RoomChange[]; password: string },
	deps: BotRoomDeps
): Promise<BotRoomSave> {
	const { origin, isCurrent } = input;
	const more = input.changes.filter((change) => isMore(change.to, change.from));
	let stepupToken: string | undefined;
	if (more.length) {
		// The password comes before everything, less rights too: a wrong one must change nothing.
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

	// What is taken away goes first: if the save is cut short, the AI is left with less, not more.
	const changes = [...input.changes.filter((change) => !more.includes(change)), ...more];
	const reasons = new Map<string, BotRoomReason>();
	let unanswered = 0;
	for (const [index, change] of changes.entries()) {
		const answer = await request(input, deps, change, stepupToken);
		if (answer.status === 'stopped') return { kind: 'stopped' };
		if (answer.status === 'ok') { unanswered = 0; continue; }
		const expired = answer.reason === 'signIn' && more.includes(change) && deps.now() - provenAt >= PROOF_LIFETIME_MS - 5000;
		reasons.set(change.id, expired ? 'passwordExpired' : answer.reason);
		// No later room can succeed without a sign-in or as a non-owner. A lost request may be a
		// one-off; two in a row (or a limit that never lifts) mean the rest would wait for nothing.
		unanswered = answer.reason === 'network' || answer.reason === 'busy' ? unanswered + 1 : 0;
		if (answer.reason === 'signIn' || answer.reason === 'owner' || unanswered === 2) {
			for (const rest of changes.slice(index + 1)) reasons.set(rest.id, 'notTried');
			break;
		}
	}

	const saved = await loadBotRooms(input, deps);
	if (saved.kind === 'stopped') return saved;
	if (saved.kind === 'failed') return { kind: 'unread', reason: saved.reason };
	const failed = changes
		.filter(({ id, to }) => (saved.access.rooms.get(id)?.rights ?? 'none') !== to)
		.map(({ id, to }) => ({ id, wanted: to, reason: reasons.get(id) ?? 'refused' as const }));
	return { kind: 'done', access: saved.access, failed };
}
