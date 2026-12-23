/**
 * The AI accounts of a room and whose they are (`GET /api/channels/{id}/ai-accounts`). The server
 * decides who learns a keeper's name and who may take an AI out of the room; this only reads its
 * answer. What it did not clearly say is unknown, and then a message says plain "Bot".
 *
 * What a room is for AI accounts, with its notice, is aiSpaceChoice.ts.
 */
import { get, writable, type Readable } from 'svelte/store';
import { normalizeServerUrl } from './serverUrl';

export type AiKind = 'member_ai' | 'server_ai' | 'unknown';
export type RoomAiAccount = { id: number; name: string; kind: AiKind; keeperName: string | null; canRemove: boolean };
/** `old`: this server has no such list. */
export type RoomAiAccounts = { state: 'ready' | 'loading' | 'old' | 'unknown'; accounts: RoomAiAccount[] };
export type AiPlace = { server: string; account: string; channel: string };

type Translate = (key: string, options?: { values?: Record<string, string | number> }) => string;

const NONE: RoomAiAccounts = { state: 'unknown', accounts: [] };
const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});

export function parseRoomAiAccounts(value: unknown): RoomAiAccounts {
	const body = record(value);
	if (typeof body.channelId !== 'string' || !Array.isArray(body.accounts)) return NONE;
	const accounts: RoomAiAccount[] = [];
	for (const entry of body.accounts.map(record)) {
		if (typeof entry.id !== 'number' || typeof entry.name !== 'string') return NONE;
		const kind: AiKind = entry.kind === 'member_ai' || entry.kind === 'server_ai' ? entry.kind : 'unknown';
		accounts.push({
			id: entry.id,
			name: entry.name,
			kind,
			keeperName: kind === 'member_ai' && typeof entry.keeperName === 'string' && entry.keeperName ? entry.keeperName : null,
			canRemove: entry.canRemove === true
		});
	}
	return { state: 'ready', accounts };
}

/** "hana's AI", "a member's AI", "server AI", or null when it cannot be told. */
export function whoseAi(t: Translate, account: Pick<RoomAiAccount, 'kind' | 'keeperName'> | undefined): string | null {
	if (account?.kind === 'server_ai') return t('room_ai.server');
	if (account?.kind !== 'member_ai') return null;
	return account.keeperName ? t('room_ai.of', { values: { name: account.keeperName } }) : t('room_ai.of_member');
}

/** The account behind a message author's id: "user-7", or "7" from an older client. */
export function authorAccountId(userId: string | null | undefined): number | null {
	const id = Number(/^(?:user-)?(\d+)$/.exec(userId ?? '')?.[1]);
	return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function accountOf(list: RoomAiAccounts | undefined, userId: string | null | undefined): RoomAiAccount | undefined {
	const id = authorAccountId(userId);
	return id === null ? undefined : list?.accounts.find((account) => account.id === id);
}

export const placeKey = ({ server, account, channel }: AiPlace): string => JSON.stringify([server, account, channel]);

const lists = writable<Record<string, RoomAiAccounts>>({});
/** Every loaded list by `placeKey`. Never shared between two servers or two accounts. */
export const roomAiLists: Readable<Record<string, RoomAiAccounts>> = { subscribe: lists.subscribe };

export type AiListDeps = {
	/** A token that is still good, or null when nobody is signed in there. */
	token: (server: string) => Promise<string | null>;
	fetch: (url: string, init: RequestInit) => Promise<Response>;
	later: (work: () => void, ms: number) => void;
};

const tickets = new Map<string, number>();
/** Authors a list was already read again for, so that somebody who left does not cause it forever. */
const asked = new Map<string, Set<number>>();
/** An author turned up while the list was on its way: look once more when it is there. */
const turnedUp = new Set<string>();
const failures = new Map<string, number>();
const RETRY_MS = 30_000, RETRIES = 5;
let counter = 0;

/** Reads the list. What was known stays on screen until the answer; a failed answer clears it. */
export async function loadRoomAiAccounts(place: AiPlace, deps: AiListDeps): Promise<void> {
	const key = placeKey(place);
	const ticket = ++counter;
	tickets.set(key, ticket);
	if (!get(lists)[key]) lists.update((all) => ({ ...all, [key]: { state: 'loading', accounts: [] } }));
	let next = NONE;
	try {
		const token = await deps.token(place.server);
		if (tickets.get(key) !== ticket) return;
		if (!token) throw new Error('signed out');
		const response = await deps.fetch(`${place.server}/api/channels/${encodeURIComponent(place.channel)}/ai-accounts`, { headers: { Authorization: `Bearer ${token}` } });
		if (response.ok) next = parseRoomAiAccounts(await response.json());
		// An older server has no such route. "Channel not found" has a type, a missing route has none.
		else if (response.status === 404 && !record(await response.json().catch(() => null)).type) next = { state: 'old', accounts: [] };
	} catch {
		// Nobody answered: unknown.
	}
	// Signed out, or asked again, meanwhile.
	if (tickets.get(key) !== ticket) return;
	tickets.delete(key);
	lists.update((all) => ({ ...all, [key]: next }));
	const again = turnedUp.delete(key);
	if (next.state !== 'unknown') {
		failures.delete(key);
		if (again && next.state === 'ready' && [...(asked.get(key) ?? [])].some((id) => !next.accounts.some((account) => account.id === id))) void loadRoomAiAccounts(place, deps);
		return;
	}
	// Nobody else asks again for a message that is already on screen.
	const failed = (failures.get(key) ?? 0) + 1;
	failures.set(key, failed);
	if (failed <= RETRIES) deps.later(() => {
		if (failures.get(key) === failed && !tickets.has(key)) void loadRoomAiAccounts(place, deps);
	}, RETRY_MS);
}

/** A message by an AI that the list does not have: it may have come in since. Reads once per author. */
export function noteAiAuthor(place: AiPlace, userId: string | null | undefined, deps: AiListDeps): void {
	const key = placeKey(place), id = authorAccountId(userId), known = get(lists)[key];
	if (id === null || known?.state === 'old' || accountOf(known, userId)) return;
	const seen = asked.get(key) ?? new Set<number>();
	if (seen.has(id)) return;
	asked.set(key, seen.add(id));
	if (tickets.has(key)) turnedUp.add(key);
	else void loadRoomAiAccounts(place, deps);
}

/** Read it again on purpose: the room was opened, or something changed there. */
export function refreshRoomAiAccounts(place: AiPlace, deps: AiListDeps): Promise<void> {
	asked.delete(placeKey(place));
	failures.delete(placeKey(place));
	return loadRoomAiAccounts(place, deps);
}

/** After a sign-out: nothing of what that server told is kept, for any account. */
export function dropAiLists(server: string): void {
	const wanted = normalizeServerUrl(server);
	const mine = (key: string) => normalizeServerUrl((JSON.parse(key) as string[])[0]) === wanted;
	for (const map of [tickets, asked, failures, turnedUp]) for (const key of [...map.keys()]) if (mine(key)) map.delete(key);
	lists.update((all) => Object.fromEntries(Object.entries(all).filter(([key]) => !mine(key))));
}
