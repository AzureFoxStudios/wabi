/**
 * A member's own AI as its keeper sees and runs it (Settings › My AI, `/api/bot/member-ai/…`).
 * The server decides everything and this file only reads its answers: what it did not clearly
 * say is a problem to show, never "you have no AI" or "this is allowed".
 *
 * Nothing here is kept in the browser. The address for an AI app holds no secret, and the
 * password proof is used for one request.
 */
import { AI_APPS, type AiApp } from './aiConnections';
import { isGuestAccount } from './guestAccount';

type Person = { dbUserId?: number | null; highestRole?: string | null; isRegistered?: boolean; isBot?: boolean };
/** Whether Settings lists the page: a registered person of this server. Unknown is no. The server asks again. */
export const canKeepAi = (user: Person | null | undefined): boolean =>
	Boolean(user?.dbUserId && user.highestRole) && !isGuestAccount(user) && user?.isBot !== true;

export type MyAiPlace = { server: string; token: string; fetch?: typeof fetch };
export type MyAiAnswer =
	| { kind: 'ok'; data: Record<string, unknown> }
	/** A clear "no" from Wabi; `reason` is its own sentence. */
	| { kind: 'refused'; status: number; reason: string }
	/** The password proof was not taken: ask again. */
	| { kind: 'password' }
	/** This server has no such route. */
	| { kind: 'old' }
	| { kind: 'signed_out' }
	/** It was sent and nobody knows what became of it. */
	| { kind: 'unsure' }
	| { kind: 'failed' };

const fields = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** One request. With a `body` it changes something, without one it reads. */
export async function askMyAi(place: MyAiPlace, path: string, body?: object, proof?: string): Promise<MyAiAnswer> {
	let response: Response;
	try {
		response = await (place.fetch ?? fetch)(`${place.server}/api/bot/member-ai/${path}`, {
			method: body ? 'POST' : 'GET',
			headers: { Authorization: `Bearer ${place.token}`, 'Content-Type': 'application/json', ...(proof ? { 'X-Stepup-Token': proof } : {}) },
			...(body ? { body: JSON.stringify(body) } : {})
		});
	} catch {
		return { kind: body ? 'unsure' : 'failed' };
	}
	const data = await response.json().catch(() => null);
	if (response.ok) return data && typeof data === 'object' ? { kind: 'ok', data: fields(data) } : { kind: body ? 'unsure' : 'failed' };
	if (response.status === 401) return { kind: proof ? 'password' : 'signed_out' };
	// Every answer of Wabi's own has a type. A missing route and a proxy have none.
	const { type, error } = fields(data);
	if (typeof type !== 'string') {
		if (response.status === 404) return { kind: 'old' };
		return { kind: body ? 'unsure' : 'failed' };
	}
	if (response.status >= 500 && response.status !== 503) return { kind: body ? 'unsure' : 'failed' };
	return { kind: 'refused', status: response.status, reason: typeof error === 'string' ? error : '' };
}

export type Wake = { myOtherAis: boolean; people: boolean; otherMembersAis: boolean };
export type MyAi = {
	requestId: string;
	username: string;
	note: string;
	/** What the owner wrote when they said no, or empty. */
	reason: string;
	status: 'open' | 'approved' | 'denied' | 'retired';
	/** Microseconds, as everywhere on this server. */
	createdAt: number;
	botUserId: number | null;
	pausedByKeeper: boolean;
	pausedByOwner: boolean;
	/** Switched off for good, which is not a pause. */
	switchedOff: boolean;
	lastUsedAt: number | null;
	wake: Wake;
	/** Not an AI: the account of the member's own computer. */
	computer: boolean;
};
export type MyAis = {
	ais: MyAi[];
	/** The owner paused every AI of the server. */
	allPaused: boolean;
	/** Whether AIs may answer each other at all here; null when the server does not say. */
	aisMayTalk: boolean | null;
};
export type MyAisView = ({ view: 'ready' } & MyAis) | { view: 'unreadable' | 'old' | 'error' | 'refused' | 'signed_out' };

const STATUSES = ['open', 'approved', 'denied', 'retired'];

/** Null when any line is not understood: a list with holes would hide an AI that costs money. */
export function readMyAis(data: Record<string, unknown>): MyAis | null {
	if (!Array.isArray(data.requests)) return null;
	const ais: MyAi[] = [];
	for (const row of data.requests.map(fields)) {
		const wake = fields(row.wake);
		const whole = typeof row.requestId === 'string' && typeof row.username === 'string' && STATUSES.includes(String(row.status))
			&& ['myOtherAis', 'people', 'otherMembersAis'].every((key) => typeof wake[key] === 'boolean');
		if (!whole || (row.status === 'approved' && typeof row.botUserId !== 'number')) return null;
		ais.push({
			requestId: row.requestId as string,
			username: row.username as string,
			note: typeof row.note === 'string' ? row.note : '',
			reason: typeof row.reason === 'string' ? row.reason : '',
			status: row.status as MyAi['status'],
			createdAt: typeof row.createdAt === 'number' ? row.createdAt : 0,
			botUserId: typeof row.botUserId === 'number' ? row.botUserId : null,
			pausedByKeeper: row.pausedByKeeper === true,
			pausedByOwner: row.pausedByOwner === true,
			switchedOff: row.switchedOff === true,
			lastUsedAt: typeof row.lastUsedAt === 'number' ? row.lastUsedAt : null,
			wake: { myOtherAis: wake.myOtherAis === true, people: wake.people === true, otherMembersAis: wake.otherMembersAis === true },
			computer: row.computer === true
		});
	}
	return { ais, allPaused: data.allAisPaused === true, aisMayTalk: typeof data.aisMayTalk === 'boolean' ? data.aisMayTalk : null };
}

export async function loadMyAis(place: MyAiPlace): Promise<MyAisView> {
	const answer = await askMyAi(place, 'mine');
	if (answer.kind === 'ok') {
		const read = readMyAis(answer.data);
		return read ? { view: 'ready', ...read } : { view: 'error' };
	}
	if (answer.kind === 'old' || answer.kind === 'signed_out') return { view: answer.kind };
	if (answer.kind === 'refused') return { view: answer.status === 503 ? 'unreadable' : 'refused' };
	return { view: 'error' };
}

/** "Joey Smith" with Claude becomes "joey-smith-claude", so people see whose AI it is. Only a suggestion. */
export function suggestedAiName(person: string, app: AiApp, own: string[] = []): string {
	const ending = `-${app === 'other' ? 'ai' : app}`;
	const base = [...person.toLowerCase().trim().replace(/^@+/, '').replace(/\s+/g, '-')].slice(0, 28 - ending.length).join('').replace(/^-+|-+$/g, '') || 'my';
	const taken = new Set(own.map((name) => name.toLowerCase()));
	for (let n = 1; ; n += 1) {
		const name = `${base}${ending}${n > 1 ? `-${n}` : ''}`;
		if (!taken.has(name)) return name;
	}
}
/** The app an AI was most likely named after, to show its steps first. */
export const likelyApp = (name: string): AiApp => AI_APPS.find((entry) => name.toLowerCase().includes(entry.id))?.id ?? 'claude';

/**
 * The one line for the member's own computer. Node runs it in every kind of terminal the same way:
 * double quotes outside, single ones inside, and nothing a shell would replace.
 */
export function computerLine(url: string): string {
	const from = `${new URL(url).origin}/computer/connect.mjs`;
	return `node -e "fetch('${from}').then(r=>r.text()).then(t=>import('data:text/javascript,'+encodeURIComponent(t)))" ${url}`;
}

export type MyAiState = 'off' | 'paused_by_both' | 'paused_by_owner' | 'paused_all' | 'paused_all_and_you' | 'paused_by_you' | 'on';
/** The one thing to say first. What only the owner can end comes before the keeper's own pause. */
export function myAiState(ai: MyAi, allPaused: boolean): MyAiState {
	if (ai.switchedOff) return 'off';
	if (ai.pausedByOwner) return ai.pausedByKeeper ? 'paused_by_both' : 'paused_by_owner';
	if (allPaused) return ai.pausedByKeeper ? 'paused_all_and_you' : 'paused_all';
	return ai.pausedByKeeper ? 'paused_by_you' : 'on';
}

export function groupMyAis(all: MyAi[]): { open: MyAi | null; kept: MyAi[]; computer: MyAi | null; denied: MyAi | null; over: MyAi[] } {
	const ais = all.filter((ai) => !ai.computer), last = ais.at(-1);
	// "Refused" stays in sight until the member asks again; older ones go to the end of the page.
	const denied = last?.status === 'denied' ? last : null;
	return {
		open: ais.find((ai) => ai.status === 'open') ?? null,
		kept: ais.filter((ai) => ai.status === 'approved'),
		computer: all.find((ai) => ai.computer && ai.status === 'approved') ?? null,
		denied,
		over: all.filter((ai) => (ai.status === 'denied' || ai.status === 'retired') && ai !== denied).reverse()
	};
}

/** Who may call the AI: the three switches in their order. That a guest never can is not one of them. */
export const WAKE_ROWS = ['myOtherAis', 'people', 'otherMembersAis'] as const satisfies readonly (keyof Wake)[];

export const ROOM_REASONS = ['human_space', 'not_joined', 'no_writing', 'ai_barred', 'marks_unreadable'] as const;
export type RoomReason = (typeof ROOM_REASONS)[number] | 'other';
export type MyAiRoom = { id: string; name: string; kind: string; here: boolean; why: RoomReason | null };
export type MyAiRooms = {
	mayPlace: boolean;
	/** Those the keeper can tick now, and those the AI is in, to take it out. */
	open: MyAiRoom[];
	closed: MyAiRoom[];
};

/** Private chats never come from this route; one that did would be left out. */
export function readMyAiRooms(data: Record<string, unknown>): MyAiRooms | null {
	if (!Array.isArray(data.rooms)) return null;
	const rooms: MyAiRoom[] = [];
	for (const row of data.rooms.map(fields)) {
		if (typeof row.channelId !== 'string' || typeof row.name !== 'string' || typeof row.here !== 'boolean') return null;
		if (row.kind === 'dm' || row.kind === 'group') continue;
		// A reason this app does not know is still a reason.
		const why = row.why === null ? null : ROOM_REASONS.find((reason) => reason === row.why) ?? 'other';
		rooms.push({ id: row.channelId, name: row.name, kind: typeof row.kind === 'string' ? row.kind : '', here: row.here, why });
	}
	rooms.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
	return { mayPlace: data.membersMayPlace === true, open: rooms.filter((room) => room.here || !room.why), closed: rooms.filter((room) => !room.here && room.why) };
}

export type MyAiConnection = { id: string; app: AiApp; url: string; signedIn: { since: number }[] };
export function readConnection(value: unknown): MyAiConnection | null {
	const row = fields(value);
	if (typeof row.id !== 'string' || typeof row.url !== 'string' || typeof row.app !== 'string') return null;
	const signedIn = (Array.isArray(row.signedIn) ? row.signedIn : []).map(fields);
	return { id: row.id, app: row.app as AiApp, url: row.url, signedIn: signedIn.map((session) => ({ since: typeof session.since === 'number' ? session.since : 0 })) };
}
export function readConnections(data: Record<string, unknown>): MyAiConnection[] | null {
	if (!Array.isArray(data.connections)) return null;
	const all = data.connections.map(readConnection);
	return all.some((connection) => !connection) ? null : (all as MyAiConnection[]);
}

export type MyAiLogLine = { at: number; key: string; other: string; room: string | null; place: 'private_chat' | 'hidden_room' | null; reason: string; by: number | null };
export type MyAiLog = { lines: MyAiLogLine[]; wakeSetByOwner: boolean };

const LOG_WORDS: Record<string, string> = {
	post: 'post', post_refused: 'post_refused', write_refused: 'write_refused',
	ai_space_closed: 'space_closed', ai_space_opened: 'space_opened',
	channel_granted: 'room_in', channel_revoked: 'room_out',
	ai_connected: 'address', ai_allowed: 'signed_in', ai_disconnected: 'signed_out',
	member_ai_approved: 'approved', member_ai_paused: 'paused', member_ai_resumed: 'resumed', member_ai_retired: 'retired', disabled: 'off',
	wake_settings_changed: 'wake', project_run: 'assistant', workspace_write: 'wrote', workspace_write_refused: 'write_refused',
	created: 'created', token_rotated: 'new_key', address_renewed: 'new_address', unprompted_allowed: 'unprompted', unprompted_removed: 'prompted',
	announcements_allowed: 'announcer', announcements_removed: 'no_announcer',
	read_only_set: 'read_only', read_only_lifted: 'may_write', renamed: 'renamed', picture_changed: 'picture',
	sponsor_set: 'sponsor', sponsor_cleared: 'sponsor', sponsor_shared: 'sponsor', sponsor_unshared: 'sponsor', sponsors_reset: 'sponsor'
};
/** Lines where it matters who did it; in the others it is the AI. */
const BY_A_PERSON = new Set(['room_in', 'room_out', 'paused', 'resumed', 'wake', 'off', 'retired', 'created', 'new_key', 'new_address', 'unprompted', 'prompted', 'announcer', 'no_announcer', 'read_only', 'may_write', 'renamed', 'picture', 'sponsor']);

/** Newest first. An event without words here is shown by its own name. */
export function readMyAiLog(data: Record<string, unknown>): MyAiLog | null {
	if (!Array.isArray(data.entries)) return null;
	const lines = data.entries.map(fields).map((entry): MyAiLogLine => {
		const event = String(entry.event ?? '');
		const kind = /^(forum|wiki|card)_/.exec(event)?.[1];
		const key = LOG_WORDS[event] ?? kind ?? 'other';
		return {
			at: typeof entry.atMicros === 'number' ? entry.atMicros : 0,
			key,
			other: event,
			room: typeof entry.channelId === 'string' ? entry.channelId : null,
			place: entry.privateChat === true ? 'private_chat' : entry.hiddenRoom === true ? 'hidden_room' : null,
			// The kind of refusal stands before its sentence.
			reason: typeof entry.reason === 'string' ? entry.reason.replace(/^(Forbidden|Bad request|Not found|Conflict|Too many requests): /i, '') : '',
			by: BY_A_PERSON.has(key) && typeof entry.actorUserId === 'number' ? entry.actorUserId : null
		};
	});
	return { lines: lines.reverse(), wakeSetByOwner: data.wakeSetByOwner === true };
}
