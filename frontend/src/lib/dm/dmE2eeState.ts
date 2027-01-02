/**
 * Per-conversation E2EE status for DM/private conversation surfaces.
 *
 * Server-side key wrapping: `/api/e2ee/channels/{id}` (status, enable, rekey).
 * Client-side: `e2ee.ts` holds device identity + room-key cache and does the
 * actual AES-GCM encryption/decryption of message payloads.
 *
 * This module is the UI-facing state: it caches the last known room status per
 * conversation so the header pill and composer indicator don't refetch on every
 * render, and exposes one enable action that both DmConversationView and DMTab
 * call.
 */
import { allowServerReadableRoom, setAlbumsAgreement, e2eeClientRealmKey, enableE2eeRoom, ensureE2eeDeviceRegistered, forgetReadable, getE2eeRoomStatus, rekeyE2eeRoom, storedE2eeRoomStatus, type E2eeRoomStatus } from '$lib/e2ee';
import { canKeepKeys } from '$lib/canKeepKeys';
import { looksLikePrivateConversationId } from '$lib/e2eeChannelPolicy';
import { deviceGetsNoKey, E2eeElsewhereError, E2eeUnansweredError } from '$lib/e2eeSendFailure';
import { roomKeepReason, type KeepReason } from '$lib/privacy/contentEgress';
import { getServerUrl } from '$lib/serverUrl';
import { writable } from 'svelte/store';

const statusCache = new Map<string, E2eeRoomStatus>();
/** Why this device gets no key, by account: it has as many devices as it may, or this browser keeps none. */
const refusals = new Map<string, unknown>();
/**
 * By account whose device was refused a key and has one now: the rooms looked at since. What was known before says nothing
 * about this key. Null: it asked again and heard nothing yet, so no room counts.
 */
const lookedSinceKey = new Map<string, Set<string> | null>();
const looked = (account = cacheKey('')): Set<string> | null | undefined => lookedSinceKey.get(account ?? '');

/**
 * Bumps whenever the cache above changes, so components that gate on a room's status
 * (privacy/contentEgress.ts) re-read `cachedE2eeStatus` instead of keeping their own copy.
 */
export const e2eeStatusRevision = writable(0);

function cacheKey(channelId: string): string | null {
	try { return `${e2eeClientRealmKey()}:${channelId}`; }
	catch { return null; }
}

/**
 * `account`: whose answer it is, taken before the question went out (`cacheKey('')`).
 * `since`: what counted as looked at then. An answer from before the key opens nothing.
 */
function remember(account: string | null, channelId: string, status: E2eeRoomStatus, since = looked(account)): E2eeRoomStatus {
	if (account) {
		const key = account + channelId;
		statusCache.set(key, status);
		since?.add(key);
		freshStatus.add(key);
		e2eeStatusRevision.update((value) => value + 1);
	}
	return status;
}

/**
 * Read-through cache: returns cached status without a network call. A miss is seeded from the
 * status this device stored last time (e2ee.ts keeps it in localStorage and never lets it
 * downgrade an observed encrypted room), so a server-readable DM does not first render as
 * "checking" on every page load. No stored status: null, and gates fail closed.
 */
export function cachedE2eeStatus(channelId: string): E2eeRoomStatus | null {
	const key = cacheKey(channelId);
	if (!key) return null;
	const cached = statusCache.get(key);
	if (cached) return cached;
	const stored = channelId ? storedE2eeRoomStatus(channelId) : null;
	if (stored) statusCache.set(key, stored);
	return stored;
}

/**
 * The one room derivation every gate uses (MessageList, MessageContent, MessageItem, the Albums
 * tab): why this room's content stays on the device, or null.
 *
 * - A known channel uses its own kind; DMs and groups read the cached status above.
 * - A channel missing from the channel list whose id is a DM/group id fails closed as a DM.
 * - Any other unlisted id is treated as a shared channel (server-readable). That room could only
 *   be encrypted if it were a DM or group; and every message that arrived encrypted is still
 *   kept by its own flag (contentEgress.keepReasonFor), whatever the room answer.
 *
 * `_revision` is `$e2eeStatusRevision`, so reactive callers re-run when the cache changes.
 */
export function roomContentKeepReason(
	channelId: string | null | undefined,
	channelType: string | null | undefined,
	_revision?: number
): KeepReason | null {
	const id = String(channelId ?? '');
	if (!id) return null;
	const type = channelType || (looksLikePrivateConversationId(id) ? 'dm' : 'text');
	const conversation = type === 'dm' || type === 'group';
	const reason = roomKeepReason({ channelType: type, policy: conversation ? cachedE2eeStatus(id) : null });
	// The server never answered after the retries (for example no E2EE endpoint): still kept, but
	// say so instead of "still checking" for good.
	if (reason === 'checking' && conversation && statusUnanswered(id)) return 'status-unavailable';
	return reason;
}

let STATUS_RETRY_DELAYS_MS = [2000, 4000, 8000];
/** Tests only: shorten the retry schedule. */
export function _setStatusRetryDelaysForTest(delays: number[]): void {
	STATUS_RETRY_DELAYS_MS = delays;
}
type StatusRequestState = { attempt: number; timer: ReturnType<typeof setTimeout> | null; inFlight: boolean; exhausted: boolean; channelId: string };
const statusRequests = new Map<string, StatusRequestState>();
/** Rooms whose status was fetched fresh this session (a seeded value is only this device's last answer). */
const freshStatus = new Set<string>();
let focusRetryBound = false;

function bindFocusRetry(): void {
	if (focusRetryBound || typeof window === 'undefined') return;
	focusRetryBound = true;
	window.addEventListener('focus', () => {
		for (const [key, state] of statusRequests) {
			if (!state.exhausted || cacheKey(state.channelId) !== key) continue;
			statusRequests.delete(key);
			ensureE2eeStatus(state.channelId);
		}
	});
}

function statusUnanswered(channelId: string): boolean {
	const key = cacheKey(channelId);
	return Boolean(key && statusRequests.get(key)?.exhausted);
}

/**
 * Fetch a room's status once per session for surfaces that gate content on it (they may open
 * before the header or composer does). A failure retries after 2, 4 and 8 seconds, then on the
 * next window focus: the same cadence the composer uses. Every consumer shares one schedule per
 * room; while nothing is known, gates stay closed.
 */
export function ensureE2eeStatus(channelId: string): void {
	if (!channelId) return;
	const key = cacheKey(channelId);
	if (!key || freshStatus.has(key)) return;
	const existing = statusRequests.get(key);
	if (existing && (existing.inFlight || existing.timer || existing.exhausted)) return;
	const state: StatusRequestState = existing ?? { attempt: 0, timer: null, inFlight: false, exhausted: false, channelId };
	statusRequests.set(key, state);
	const run = (): void => {
		state.timer = null;
		if (cacheKey(channelId) !== key) { statusRequests.delete(key); return; } // somebody else is signed in by now
		state.inFlight = true;
		const since = looked();
		refreshE2eeStatus(channelId)
			.then(() => {
				statusRequests.delete(key);
				if (looked() === since) freshStatus.add(key);
				else { freshStatus.delete(key); ensureE2eeStatus(channelId); } // the key came while this was on its way
			})
			.catch(() => {
				state.inFlight = false;
				const delay = STATUS_RETRY_DELAYS_MS[state.attempt];
				state.attempt += 1;
				if (delay === undefined) {
					state.exhausted = true;
					bindFocusRetry();
					e2eeStatusRevision.update((value) => value + 1);
					return;
				}
				state.timer = setTimeout(run, delay);
			});
	};
	run();
}

/** Fetch fresh status and update the cache (fail-closed: errors leave the cache as-is). */
export async function refreshE2eeStatus(channelId: string): Promise<E2eeRoomStatus> {
	const account = cacheKey('');
	const since = looked(account) ?? new Set<string>();
	return remember(account, channelId, await getE2eeRoomStatus(channelId, false), since);
}

/** What stands in the way of a key on this device, or null. `_revision` is `$e2eeStatusRevision`. */
export function whyNoKeyHere(_revision?: number): unknown {
	return refusals.get(cacheKey('') ?? '') ?? null;
}

/** This device just got the key it was refused, and nobody has asked since how this room stands: an encrypted one stays shut until then. */
export function keyIsNewHere(channelId: string, _revision?: number): boolean {
	const since = looked(), key = cacheKey(channelId);
	return since === null || Boolean(since && key && !since.has(key));
}

/** Asks for this device's key. False where it gets none; a line that dropped throws, and what was known stays. */
export async function deviceHasKey(): Promise<boolean> {
	const key = cacheKey('');
	let refusal: unknown = null;
	try { await ensureE2eeDeviceRegistered(); }
	catch (error) {
		if (!deviceGetsNoKey(error)) throw error;
		console.warn('[E2EE] This device gets no key:', error);
		refusal = error;
	}
	const before = key ? refusals.get(key) : undefined;
	if (key && (refusal ? String(before) !== String(refusal) : before || lookedSinceKey.get(key) === null)) {
		if (refusal) { refusals.set(key, refusal); lookedSinceKey.delete(key); }
		else { refusals.delete(key); lookedSinceKey.set(key, new Set()); freshStatus.clear(); }
		e2eeStatusRevision.update((value) => value + 1);
	}
	return !refusal;
}

/** One of the account's devices was removed: where this one was refused a key, or is `missing` in the list, it asks again. */
export async function askForKeyAgain(missing = false): Promise<void> {
	if (!missing && !whyNoKeyHere()) return;
	const key = cacheKey('');
	try { await deviceHasKey(); }
	catch (error) {
		// There is a place now, so the refusal says nothing any more. The views stay shut and ask again by themselves.
		if (key && refusals.delete(key)) {
			lookedSinceKey.set(key, null);
			freshStatus.clear();
			e2eeStatusRevision.update((value) => value + 1);
		}
		throw error;
	}
}

/** Worth another look by itself: nothing is known yet, or encryption or its next key waits for somebody and this device could make it. */
export const worthAnotherLook = (status: E2eeRoomStatus | null, noKey: unknown): boolean => !status
	|| (!noKey && (status.enabled ? Boolean(status.needsRekey && status.missingUserIds?.length) : !status.serverReadableSelected));

/** When a view that has seen nothing new looks again: soon, then ever more seldom, down to once a minute. A weak line has better things to carry. */
export function timesToLook(first = 4_000, longest = 60_000) {
	let pause = first;
	let next = 0;
	return {
		/** It is time, and the next one is this much later. */
		due(now = Date.now()): boolean {
			if (now < next) return false;
			next = now + pause;
			pause = Math.min(pause * 2, longest);
			return true;
		},
		/** Something happened: the line is back, or somebody asked. */
		again(): void { pause = first; next = 0; }
	};
}

/**
 * Encrypt future messages when every participant has an updated device.
 * Existing server-readable history remains readable; an explicit readable
 * choice on a new room is respected. With an AI account in the conversation the
 * server keeps naming it as missing, so nothing is turned on here: it would shut the
 * AI out for good, and a person decides that (`dm/aiAccountsInEncryption.ts`).
 * A device that gets no key only asks how things stand, because plenty of conversations need none. What
 * the person can do is said by `dmSendGate` on plain http, and by `whyNoKeyHere` for a device that was refused one.
 */
export async function prepareNewConversationEncryption(channelId: string): Promise<E2eeRoomStatus> {
	const account = cacheKey('');
	const hasKey = canKeepKeys() && await deviceHasKey();
	if (cacheKey('') !== account) throw new E2eeElsewhereError();
	if (!hasKey) return refreshE2eeStatus(channelId);
	const found = await getE2eeRoomStatus(channelId, false);
	if (found.enabled || found.serverReadableSelected || found.missingUserIds.length) return remember(account, channelId, found);
	// Nobody hears of a status that ends here: a message field would open for it, server-readable.
	try { return await turnOnE2ee(channelId, [], { byItself: true }); }
	catch (error) {
		if (cacheKey('') !== account) throw new E2eeElsewhereError();
		// Somebody chose server-readable messages meanwhile. That goes before what this device does by itself.
		const now = cachedE2eeStatus(channelId);
		if (now?.serverReadableSelected) return now;
		throw error;
	}
}

export async function chooseServerReadable(channelId: string): Promise<E2eeRoomStatus> {
	await allowServerReadableRoom(channelId);
	return refreshE2eeStatus(channelId);
}

/**
 * Every current member agreed to server-readable albums in this conversation, as far as this
 * device last heard. The server decides on each album write; callers that are about to upload a
 * readable copy ask again first (`confirmAlbumsAgreed`). `_revision` is `$e2eeStatusRevision`.
 */
export function roomAlbumsAgreed(channelId: string | null | undefined, _revision?: number): boolean {
	const id = String(channelId ?? '');
	return id ? cachedE2eeStatus(id)?.albumsAgreed === true : false;
}

/** Ask the server now: nothing readable is uploaded on the word of a stale cache. */
export async function confirmAlbumsAgreed(channelId: string): Promise<boolean> {
	try {
		return (await refreshE2eeStatus(channelId)).albumsAgreed === true;
	} catch {
		return false;
	}
}

export async function setRoomAlbumsAgreement(channelId: string, agree: boolean): Promise<E2eeRoomStatus> {
	await setAlbumsAgreement(channelId, agree);
	return refreshE2eeStatus(channelId);
}

/** Probe the endpoint once per session so a stale cache never lies about capabilities. */
let probed = false;
export async function probeE2eeOnce(): Promise<void> {
	if (probed) return;
	probed = true;
	try {
		await getE2eeRoomStatus('');
	} catch {
		// Endpoint present but "no conversation" style errors are fine.
	}
}

/**
 * Turn on E2EE for a conversation. Rekeys when the participant set changed.
 * Returns the fresh status. Callers show the actual setup failure to the user, and how things stand
 * is known then all the same (`cachedE2eeStatus`), except after an `E2eeUnansweredError`.
 */
export async function turnOnE2ee(channelId: string, withoutAiAccounts: number[] = [], how: { byItself?: boolean } = {}): Promise<E2eeRoomStatus> {
	const account = cacheKey('');
	try { return remember(account, channelId, await enableE2eeRoom(channelId, withoutAiAccounts, how)); }
	catch (error) {
		if (cacheKey('') !== account) throw new E2eeElsewhereError();
		// Another participant may have turned it on while this device wrapped the room key, or only the answer got lost.
		const status = await refreshE2eeStatus(channelId).catch(() => null);
		if (status?.enabled) return status;
		throw status ? error : new E2eeUnansweredError(error);
	}
}

/** The server says that encryption is on in a conversation now, or has a new key. An older "server-readable" no longer counts here, also without a line. */
export function encryptionIsOn(channelId: string): void {
	const key = cacheKey(channelId);
	const known = key ? statusCache.get(key) : null;
	if (!key || (known?.enabled && !known.needsRekey)) return;
	forgetReadable(channelId);
	statusCache.delete(key);
	freshStatus.delete(key);
	e2eeStatusRevision.update((value) => value + 1);
}

/** Rekey after membership changes (or when the server reports needsRekey). `byItself`: nobody pressed a button for it, so it can still need keys afterwards (`rekeyE2eeRoom`). */
export async function rekeyE2ee(channelId: string, byItself = false): Promise<E2eeRoomStatus> {
	const account = cacheKey('');
	return remember(account, channelId, await rekeyE2eeRoom(channelId, true, byItself));
}

/** Clear cached state (e.g. account/session switch). */
export function clearE2eeCache(): void {
	statusCache.clear();
	freshStatus.clear();
	refusals.clear();
	lookedSinceKey.clear();
	for (const state of statusRequests.values()) if (state.timer) clearTimeout(state.timer);
	statusRequests.clear();
	e2eeStatusRevision.update((value) => value + 1);
}

/** True when the server we're talking to serves the E2EE endpoint. */
export function isE2eeEndpointReachable(): boolean {
	return typeof getServerUrl() === 'function' && !import.meta.env.SSR;
}
