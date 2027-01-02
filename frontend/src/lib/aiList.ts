/**
 * The server's AIs and bots as the owner sees them in one table (`/api/bot/ais`, Server Center › AI and bots):
 * which there are, whose they are, who is signed in, and what the owner does with one. What it
 * may do in which room is in botRoomAccess.ts; a member's own AI is paused and ended through
 * ownerAiRequests.ts.
 */
import type { AiApp } from './aiConnections';
import { revealHidden } from './nameMarks';

/** `server` and `project`: connected by the owner. `member`: a member's own. `key`: a bot, a program with a key. `address`: an address that posts. */
export type AiKind = 'server' | 'project' | 'member' | 'key' | 'address';
export type AiKeeper = { id: number; name: string | null; pausedByKeeper: boolean; pausedByOwner: boolean; inGoodStanding: boolean };
export type Ai = {
	id: number; name: string;
	/** The name with its hidden characters written out. */
	shown: string;
	/** The name it was made with, when it has another one now. It goes on calling the AI. */
	firstName: string | null;
	kind: AiKind;
	/** The account of a member's own computer: it passes work on and is no AI. */
	computer: boolean;
	project: { id: string; name: string } | null;
	keeper: AiKeeper | null;
	/** One for `server` and `project`; a member's own AI can have several. */
	connections: { id: string; app: AiApp; url: string }[];
	people: { name: string | null; app: string; since: number }[];
	/** Seconds. */
	lastUsedAt: number | null;
	/** Tells two keys of one bot apart, and whether a program has used the one it has now. */
	keyMadeAt: number | null; keyUsed: boolean;
	rooms: number; readOnlyRooms: number;
	/** The one channel of an address; null when it is gone. */
	posts: { id: string; name: string } | null;
};
/** `old`: this server cannot do it yet. */
export type AiList = { view: 'ready'; ais: Ai[] } | { view: 'old' | 'error' };

type Place = { server: string; token: string; fetch?: typeof fetch };
type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => (value && typeof value === 'object' ? (value as Fields) : {});
const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const count = (value: unknown): number => (typeof value === 'number' ? value : 0);
const rows = (value: unknown): Fields[] => (Array.isArray(value) ? value.map(fields) : []);
const KINDS = ['server', 'project', 'member', 'key', 'address'];

/** Null when a row is not understood: a table with a hole would hide an AI. */
export function readAis(body: unknown): Ai[] | null {
	const given = fields(body).ais;
	if (!Array.isArray(given)) return null;
	const ais: Ai[] = [];
	for (const row of given.map(fields)) {
		if (typeof row.botUserId !== 'number' || !text(row.name) || !KINDS.includes(String(row.kind))) return null;
		const keeper = fields(row.keeper), project = fields(row.project), posts = fields(row.posts);
		ais.push({
			id: row.botUserId, name: String(row.name), shown: revealHidden(String(row.name)), firstName: text(row.firstName), kind: row.kind as AiKind, computer: row.computer === true,
			project: text(project.id) ? { id: String(project.id), name: text(project.name) ?? String(project.id) } : null,
			keeper: typeof keeper.id === 'number' ? {
				id: keeper.id, name: text(keeper.name) && revealHidden(String(keeper.name)),
				pausedByKeeper: keeper.pausedByKeeper === true, pausedByOwner: keeper.pausedByOwner === true, inGoodStanding: keeper.inGoodStanding !== false
			} : null,
			connections: rows(row.connections).flatMap((entry) => (text(entry.id) && text(entry.url) ? [{ id: String(entry.id), app: (text(entry.app) ?? 'other') as AiApp, url: String(entry.url) }] : [])),
			people: rows(row.people).map((entry) => ({ name: text(entry.name), app: text(entry.app) ?? '', since: count(entry.since) })),
			lastUsedAt: typeof row.lastUsedAt === 'number' ? row.lastUsedAt : null,
			keyMadeAt: typeof row.keyMadeAt === 'number' ? row.keyMadeAt : null, keyUsed: row.keyUsed === true,
			rooms: count(row.rooms), readOnlyRooms: count(row.readOnlyRooms),
			posts: text(posts.id) ? { id: String(posts.id), name: text(posts.name) ?? String(posts.id) } : null
		});
	}
	return ais.sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
}

export type AiState = 'on' | 'waiting' | 'paused' | 'stopped';
/** `waiting`: it has an address, and no app is signed in with it. */
export function aiState(ai: Ai): AiState {
	if (ai.keeper && !ai.keeper.inGoodStanding) return 'stopped';
	if (ai.keeper?.pausedByKeeper || ai.keeper?.pausedByOwner) return 'paused';
	return ai.kind !== 'key' && ai.kind !== 'address' && !ai.people.length ? 'waiting' : 'on';
}

/** The first of "claude", "claude-2" … that nobody here has, to offer as the name of a new one. */
export const freeName = (app: AiApp, ais: readonly Ai[], people: readonly string[] = []): string => freeNameLike(app === 'other' ? 'ai' : app, ais, people);

export function freeNameLike(wanted: string, ais: readonly Ai[], people: readonly string[] = []): string {
	const taken = new Set([...people, ...ais.flatMap((ai) => [ai.name, ai.firstName ?? ''])].map((name) => name.toLowerCase()));
	for (let next = 1; ; next++) {
		const name = next === 1 ? wanted : `${wanted}-${next}`;
		if (!taken.has(name)) return name;
	}
}

const MINUTE = 60, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** "5 minutes ago", in the language of the app. Seconds, as the server counts. */
export function ago(at: number, now: number, locale?: string): string {
	const past = Math.max(0, now - at);
	const [size, unit] = past < HOUR ? [MINUTE, 'minute'] as const : past < DAY ? [HOUR, 'hour'] as const : [DAY, 'day'] as const;
	if (past >= 30 * DAY) return new Date(at * 1000).toLocaleDateString(locale, { dateStyle: 'medium' });
	return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(-Math.floor(past / size), unit);
}

const headers = (place: Place) => ({ Authorization: `Bearer ${place.token}`, 'Content-Type': 'application/json' });

export async function loadAis(place: Place): Promise<AiList> {
	try {
		const response = await (place.fetch ?? fetch)(`${place.server}/api/bot/ais`, { headers: headers(place), signal: AbortSignal.timeout(30_000) });
		const body = await response.json().catch(() => null);
		if (response.ok) {
			const ais = readAis(body);
			return ais ? { view: 'ready', ais } : { view: 'error' };
		}
		// Any 404 of Wabi's own has a type.
		return { view: response.status === 404 && typeof fields(body).type !== 'string' ? 'old' : 'error' };
	} catch {
		return { view: 'error' };
	}
}

/** `refused`: nothing was changed, `reason` is the server's sentence. `unsure`: nobody knows. */
export type AiAnswer = { outcome: 'done' } | { outcome: 'refused'; reason: string | null } | { outcome: 'unsure' };

async function send(place: Place, what: string, body: object): Promise<AiAnswer> {
	let response: Response;
	try {
		response = await (place.fetch ?? fetch)(`${place.server}/api/bot/ais/${what}`, { method: 'POST', headers: headers(place), body: JSON.stringify(body) });
	} catch {
		return { outcome: 'unsure' };
	}
	const answer = fields(await response.json().catch(() => null));
	if (response.ok) return { outcome: 'done' };
	// 503 with Wabi's own type is a clear "no"; another failure may have come after a part was done.
	if (response.status >= 500 && !(response.status === 503 && typeof answer.type === 'string')) return { outcome: 'unsure' };
	return { outcome: 'refused', reason: text(answer.error) };
}

export const renameAi = (place: Place, id: number, name: string): Promise<AiAnswer> => send(place, 'name', { botUserId: id, name });
export const disconnectAi = (place: Place, id: number): Promise<AiAnswer> => send(place, 'disconnect', { botUserId: id });
