/**
 * How an invitation is asked for. No words in here: the channel list and the first set-up of a new server
 * need this, and every word a file names comes along with it. The words are in invitations.ts.
 */
import { ensureFreshAccessToken } from './api/authRefresh';
import { getAuthToken } from './authSession';
import { makeInvitation, type FarDoor } from './hostInvites';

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

export interface Made { id: string; token: string; expiresAt: number; uses: number; forever?: boolean; noLimit?: boolean; door?: FarDoor }

export type Request = (url: string, options: RequestInit) => Promise<Response>;

/** An answer that says no keeps its words and its number for `invitationProblem`. */
export async function askServer(server: string, method: string, path = '', body?: unknown, request: Request = fetch): Promise<Record<string, unknown>> {
	// The list stays open for long, and the sign-in lasts 15 minutes.
	await ensureFreshAccessToken(server).catch(() => false);
	const response = await request(`${server.replace(/\/+$/, '')}/api/invites${path}`, {
		method,
		headers: { Authorization: `Bearer ${getAuthToken(server) ?? ''}`, 'Content-Type': 'application/json' },
		credentials: 'omit',
		signal: AbortSignal.timeout(20_000),
		...(body === undefined ? {} : { body: JSON.stringify(body) })
	}).catch(() => { throw new Error('No answer to a question about invitations'); });
	const data = await response.json().catch(() => null) as Record<string, unknown> | null;
	if (!response.ok || !data) throw Object.assign(new Error(String(data?.error ?? `Invitations: ${response.status}`)), { status: response.status });
	return data;
}

export async function makeOne(server: string, wish: Wish, request?: Request): Promise<Made> {
	const make = (one: Wish) => askServer(server, 'POST', '', asked(one), request) as unknown as Promise<Made>;
	try { return await make(wish); } catch (cause) {
		// An older server refuses a field it does not know, before it makes anything.
		if (!wish.once || (cause as { status?: number }).status !== 422) throw cause;
		return make({ ...wish, once: undefined });
	}
}
