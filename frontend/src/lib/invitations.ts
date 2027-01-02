/**
 * The owner's list of invitations: what the server says about each link, and what can be done with it.
 * The server keeps no link, only how to recognise it; the owner's server can make the same one again.
 */
import { ensureFreshAccessToken } from './api/authRefresh';
import { getAuthToken } from './authSession';
import { makeInvitation, type FarDoor } from './hostInvites';
import { PlainProblem, plainProblem, type Problem } from './hosting/plainProblem';

/** The server lets only the owner make, see or end invitations. */
export function canCreateInvites(role: string | null | undefined): boolean {
	return (role ?? '').toLowerCase() === 'owner';
}

/** False when the address only works on this computer, or is plain http on the internet: a link to it would not work. */
export function canShareServerAddress(server: string): boolean {
	try {
		makeInvitation(server, '0'.repeat(64));
		return true;
	} catch {
		return false;
	}
}

export type InvitationState = 'waiting' | 'used' | 'ran_out' | 'taken_back';

export interface Invitation {
	id: string;
	state: InvitationState;
	/** Milliseconds; null: it lasts for ever. */
	until: number | null;
	/** Milliseconds from now, by the server's clock: this device's own may be a day off. */
	left: number | null;
	/** How many it lets in; null: as many as come. */
	places: number | null;
	used: number;
	roleId: string | null;
	/** Its role was deleted, so it lets nobody in until the role is taken off it. */
	roleGone: boolean;
	/** It works from another house too. */
	fromAfar: boolean;
	/** `older`: made before Wabi could make the same link again. `key_changed`: with a key the server has no more. */
	copy: 'ready' | 'key_changed' | 'older';
	/** What only the second file knows. Missing where it can't be read, or for a link from before. */
	whom: string;
	madeAt: number | null;
	opened: number | null;
	lastOpenedAt: number | null;
	joined: { userId: number; name: string | null; at: number }[] | null;
	/** How many came in without a note of who: with an older version, or with a link from before. */
	nameless: number;
}

export interface InvitationList { invitations: Invitation[]; joiningClosed: boolean; notesUnreadable: boolean; /** By how much the server's clock is ahead, in milliseconds. */ ahead: number }

const seconds = (value: unknown): number | null => (typeof value === 'number' && value > 0 ? value * 1000 : null);

/** The desktop app can be newer than the server it talks to, and an older server only sends what this is made of. */
function stateOf(raw: Record<string, unknown>, now: number): InvitationState {
	const said = (['waiting', 'used', 'ran_out', 'taken_back'] as const).find((state) => state === raw.state);
	if (said) return said;
	if (raw.revoked === true) return 'taken_back';
	if (raw.consumed === true) return 'used';
	return Number(raw.expiresAt) * 1000 > now ? 'waiting' : 'ran_out';
}

export function readInvitation(raw: Record<string, unknown>, now = Date.now()): Invitation {
	const until = raw.forever === true ? null : seconds(raw.expiresAt);
	return {
		id: String(raw.id),
		state: stateOf(raw, now),
		until,
		left: until === null ? null : until - now,
		places: raw.noLimit === true ? null : Number(raw.uses),
		used: Number(raw.used) || 0,
		roleId: typeof raw.roleId === 'string' ? raw.roleId : null,
		roleGone: raw.roleGone === true,
		fromAfar: raw.fromAfar === true,
		copy: raw.copy === 'ready' || raw.copy === 'key_changed' ? raw.copy : 'older',
		whom: typeof raw.for === 'string' ? raw.for : '',
		madeAt: seconds(raw.madeAt),
		opened: typeof raw.opened === 'number' ? raw.opened : null,
		lastOpenedAt: seconds(raw.lastOpenedAt),
		joined: Array.isArray(raw.joined)
			? (raw.joined as Record<string, unknown>[]).map((one) => ({ userId: Number(one.userId), name: typeof one.name === 'string' ? one.name : null, at: Number(one.at) * 1000 }))
			: null,
		nameless: Math.max(0, (Number(raw.used) || 0) - (Array.isArray(raw.joined) ? raw.joined.length : 0))
	};
}

/** The living ones first, then the ended ones; in both the newest on top, and those without a date last. */
export function sorted(all: Invitation[]): { living: Invitation[]; ended: Invitation[] } {
	const list = all.toSorted((a, b) => (b.madeAt ?? 0) - (a.madeAt ?? 0));
	return { living: list.filter(({ state }) => state === 'waiting'), ended: list.filter(({ state }) => state !== 'waiting') };
}

type Words = (key: string, options?: { values?: Record<string, string | number> }) => string;
/** What the list calls it: who it is for, or else when it was made. */
export function titleOf(one: Pick<Invitation, 'whom' | 'madeAt'>, t: Words, day: (at: number) => string): string {
	return one.whom || (one.madeAt ? t('invitations.link_of', { values: { day: day(one.madeAt) } }) : t('invitations.older_link'));
}

/** How long, as the form offers it. `forever` has no end. */
export const TIMES = ['1', '24', '168', '720', 'forever'] as const;
/** For how many people. `all`: whoever has the link. */
export const PEOPLE = ['1', '5', '25', '100', 'all'] as const;
/** Hours, and a number: what stands in the lists, or one somebody typed. */
export type Time = 'forever' | `${number}`;
export type People = 'all' | `${number}`;
/** What the server takes: `MAX_USES` and a year. */
export const MOST_PEOPLE = 500, MOST_DAYS = 365;

/** `once`: the page's own number for this wish, so that the same wish sent twice makes one link. */
export interface Wish { whom: string; people: People; time: Time; roleId?: string; once?: string }
/** Browsers offer `randomUUID` only over https. */
export const newNumber = (): string => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');

/** The words of `POST /api/invites`. */
export function asked({ whom, people, time, roleId, once }: Wish): Record<string, unknown> {
	return {
		...(time === 'forever' ? { forever: true } : { expiresInHours: Number(time) }),
		...(people === 'all' ? { noLimit: true } : { uses: Number(people) }),
		...(whom.trim() ? { for: whom.trim() } : {}),
		...(roleId ? { roleId } : {}),
		...(once ? { once } : {})
	};
}

/** What is different from now on. Empty fields leave it as it is; `people` counts from now. */
export interface Change { whom?: string; time?: Time | ''; people?: People | ''; noRole?: boolean }

/** The words of `PATCH /api/invites/{id}`. */
export function changed({ whom, time, people, noRole }: Change): Record<string, unknown> {
	return {
		...(whom === undefined ? {} : { for: whom.trim() }),
		...(!time ? {} : time === 'forever' ? { forever: true } : { expiresInHours: Number(time) }),
		...(!people ? {} : people === 'all' ? { noLimit: true } : { places: Number(people) }),
		...(noRole ? { noRole: true } : {})
	};
}

type Request = (url: string, options: RequestInit) => Promise<Response>;

async function call(server: string, method: string, path = '', body?: unknown, request: Request = fetch): Promise<Record<string, unknown>> {
	// The list stays open for long, and the sign-in lasts 15 minutes.
	await ensureFreshAccessToken(server).catch(() => false);
	const response = await request(`${server.replace(/\/+$/, '')}/api/invites${path}`, {
		method,
		headers: { Authorization: `Bearer ${getAuthToken(server) ?? ''}`, 'Content-Type': 'application/json' },
		credentials: 'omit',
		signal: AbortSignal.timeout(20_000),
		...(body === undefined ? {} : { body: JSON.stringify(body) })
	}).catch(() => { throw new PlainProblem('invitations.problem_signal'); });
	const data = await response.json().catch(() => null) as Record<string, unknown> | null;
	if (!response.ok || !data) throw Object.assign(new Error(String(data?.error ?? `Invitations: ${response.status}`)), { status: response.status });
	return data;
}
const at = (id: string) => `/${encodeURIComponent(id)}`;

export interface Made { id: string; token: string; expiresAt: number; uses: number; forever?: boolean; noLimit?: boolean; door?: FarDoor }

export async function listInvitations(server: string, request?: Request): Promise<InvitationList> {
	const data = await call(server, 'GET', '', undefined, request);
	// An older server does not say what time it is.
	const now = seconds(data.now) ?? Date.now();
	const notesUnreadable = data.notesUnreadable === true;
	const invitations = ((data.invites ?? []) as Record<string, unknown>[]).map((one) => readInvitation(one, now));
	return {
		ahead: now - Date.now(),
		// One line above the list says it for all of them.
		invitations: notesUnreadable ? invitations.map((one) => ({ ...one, nameless: 0 })) : invitations,
		joiningClosed: data.joiningClosed === true,
		notesUnreadable
	};
}
export async function makeOne(server: string, wish: Wish, request?: Request): Promise<Made> {
	const make = (one: Wish) => call(server, 'POST', '', asked(one), request) as unknown as Promise<Made>;
	try { return await make(wish); } catch (cause) {
		// An older server refuses a field it does not know, before it makes anything.
		if (!wish.once || (cause as { status?: number }).status !== 422) throw cause;
		return make({ ...wish, once: undefined });
	}
}
export const secretAgain = async (server: string, id: string, request?: Request) => String((await call(server, 'POST', `${at(id)}/link`, undefined, request)).token);
export const changeOne = (server: string, id: string, change: Change, request?: Request) => call(server, 'PATCH', at(id), changed(change), request);
export const takeBack = (server: string, id: string, request?: Request) => call(server, 'DELETE', at(id), undefined, request);
export const removeOne = (server: string, id: string, request?: Request) => call(server, 'POST', `${at(id)}/remove`, undefined, request);

/** What the server answers about invitations (core/crates/wabi-server/src/api/invites.rs), in the app's own words. */
export const KNOWN_HERE = [
	['Owner access required to manage invitations', 'invitations.only_owner'],
	['Too many open invitations', 'invitations.problem_too_many'],
	['The list of invitations is full', 'invitations.problem_full'],
	['Choose a role from the current list', 'invitations.problem_role'],
	['This link cannot be made again', 'invitations.copy_key_changed'],
	['This invitation lets nobody in any more', 'invitations.problem_ended'],
	['This invitation was taken back', 'invitations.problem_taken_back'],
	['This invitation still lets somebody in', 'invitations.problem_still_open'],
	['Unknown invitation', 'invitations.problem_gone'],
	['Invitation registry is damaged', 'invitations.problem_damaged'],
	// The address of this server
	['This address cannot identify your computer', 'invitations.problem_address'],
	['Internet invitations require HTTPS', 'invitations.problem_address']
] as const;

/** `detail` is for the log: what a server says about a failure is not written for people. */
export function invitationProblem(cause: unknown, otherwise = 'invitations.problem_failed'): string {
	const why: Problem = plainProblem(cause, otherwise, KNOWN_HERE);
	if (why.detail) console.warn('[Invitations]', why.detail);
	return why.text;
}

// ---------- the friend's side ----------

/** What the server says to somebody who holds the link. */
export interface Standing { state: InvitationState | 'closed' | 'unknown'; ranOutAt?: number }

/** Null: nobody said so, or the server is an older one. Then the page goes on, and joining says what is wrong. */
export async function askAboutInvitation(server: string, token: string, request: Request = fetch): Promise<Standing | null> {
	try {
		const response = await request(`${server}/api/invites/look`, {
			method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
			credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20_000)
		});
		if (!response.ok) return null;
		const said = await response.json() as { state?: unknown; ranOutAt?: unknown };
		const state = (['waiting', 'used', 'ran_out', 'taken_back', 'closed', 'unknown'] as const).find((one) => one === said.state);
		return state ? { state, ranOutAt: seconds(said.ranOutAt) ?? undefined } : null;
	} catch { return null; }
}
