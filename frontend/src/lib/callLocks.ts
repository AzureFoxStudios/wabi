/**
 * callLocks.ts: which call has which lock, what the screens hear of it, and what becomes of a call that is not who it says it is.
 * Calls of two have one (callLock/callLock.ts), and so have groups (callLock/groupLock.ts). Voice rooms have none yet.
 */

import { get } from 'svelte/store';
import { tick } from 'svelte';
import type { Socket } from 'socket.io-client';
import { keyOfAccount } from './authSession';
import { callAccountId } from './callIdentity';
import type { CallLock, LockView, WhyWrong } from './callLock/callLock';
import type { GroupHost, GroupLock, KeyLine } from './callLock/groupLock';
import type { LockedWire, PieceLock } from './callLock/lockedWire';
import type { CallLockParts } from './callLock/parts';
import { recordedHere, recordsUnderLock } from './callRecordingPresence';
import { callSessionManager } from './callSessionManager';
import { directCallSessionId, wabidbDmSessionKey } from './callSessionTypes';
import { callLockViews, incomingCall } from './callingStateStores';
import { callDevice } from './e2ee';
import { scriptLater } from './loadLater';
import { stableUserPrefix } from './pictureStreams';
import type { GroupCard } from './voiceAdmission';

const LOOK_MS = 500;
const locks = new Map<string, { lock: CallLock; clock: ReturnType<typeof setInterval> }>();

let parts: CallLockParts | null = null;
const getParts = scriptLater(() => import('./callLock/parts'), import.meta.url, (file) => {
	const found = Object.values(file).find((one): one is CallLockParts => Boolean((one as CallLockParts | null)?.LockedWire));
	if (!found) throw new Error('The file of the lock holds no lock');
	return found;
});
/**
 * What locks a call comes with the first one, and is here before anything of it goes out. When it gets lost on the way, the call does
 * not begin: none goes on in the open because of that. The next try asks for it again.
 */
export async function bringLocks(): Promise<void> { parts ??= await getParts(); }
function brought(): CallLockParts {
	if (!parts) throw new Error('What locks a call is not here');
	return parts;
}
// While it rings, so that nobody who answers waits for it.
incomingCall.subscribe((ring) => { if (ring) void bringLocks().catch(() => undefined); });

let forged: (peer: string, why: WhyWrong) => void = () => {};
/** The one thing to do about a call that is not with whom it says: to end it. */
export function whenForged(then: typeof forged): void { forged = then; }

const me = (): string => stableUserPrefix(String(callAccountId()));
/** `id` as in callSessionManager. Done when it can be seen. null: that call is over. */
function shows(id: string, view: LockView | null): Promise<void> {
	if (view || id in get(callLockViews)) callLockViews.update(({ [id]: _before, ...others }) => (view ? { ...others, [id]: view } : others));
	return tick();
}

/** With whom a call of this account was locked on this device before, and in which groups. An open one with them asks first. */
const LOCKED_WITH = 'wabi.calls.locked', MOST_KEPT = 300;
function lockedWith(): string[] {
	const key = keyOfAccount(LOCKED_WITH);
	try {
		const list: unknown = JSON.parse((key && localStorage.getItem(key)) || '[]');
		return Array.isArray(list) ? list.filter((one): one is string => typeof one === 'string') : [];
	} catch { return []; }
}
function rememberLocked(whom: string): void {
	const key = keyOfAccount(LOCKED_WITH), before = lockedWith();
	if (!key || before.includes(whom)) return;
	try { localStorage.setItem(key, JSON.stringify([...before, whom].slice(-MOST_KEPT))); } catch { /* then the next open call does not ask */ }
}

/** A call of two begins on this side. */
export function beginLock(peer: string, part: 'caller' | 'called'): CallLock {
	endLock(); // one at a time
	const id = directCallSessionId(peer), own = me(), other = stableUserPrefix(peer);
	const lock = new (brought().CallLock)(wabidbDmSessionKey(own, other), own, other, part, {
		identity: callDevice(),
		lockedBefore: lockedWith().includes(other),
		show(view) {
			const shown = shows(id, view);
			if (view.state === 'locked') rememberLocked(other);
			if (view.state === 'wrong') forged(peer, view.why as WhyWrong);
			return shown;
		},
		recording(on) {
			recordsUnderLock({ userId: other, username: callSessionManager.get(id)?.participants.find(({ userId }) => userId === peer)?.username }, on);
		}
	});
	if (get(recordedHere) === id) lock.recordsNow(true);
	locks.set(id, { lock, clock: setInterval(() => lock.tick(), LOOK_MS) });
	return lock;
}

/** The lock of the call with this person that goes on now. None can go on without one: then it says on the screen how it is. */
export const lockFor = (peer: string): CallLock => locks.get(directCallSessionId(peer))?.lock ?? beginLock(peer, 'called');

/** What the relay and the lane of a call take for the connection (lockedWire.ts). `anew`: both have to begin again. */
export const lockedLine = (under: unknown, lock: PieceLock, anew: () => void): LockedWire => new (brought().LockedWire)(under, lock, anew);

/** The call of two is over. */
export function endLock(): void {
	for (const [id, { lock, clock }] of locks) { clearInterval(clock); lock.end(); void shows(id, null); }
	locks.clear();
}

// --- the call of a group ---

/** What the server says about the devices in the call of a group (group_calls.rs). */
interface DeviceWords { channelId?: string; userId?: string; socketId?: string; socketIds?: string[]; lock?: unknown; dropped?: boolean }
/** And what one of them says to this one. */
interface KeysCame { sessionId?: string; userId?: string; senderSocket?: string; words?: unknown }
/** The server takes words for so many devices at once. */
const MOST_AT_ONCE = 128;

interface GroupCall {
	readonly channelId: string;
	readonly lock: GroupLock;
	readonly clock: ReturnType<typeof setInterval>;
	/** LiveKit carries it. That way has no lock yet, whatever the keys say. */
	livekit: boolean;
	/** Listens to the connection of now no longer. */
	quiet: () => void;
}
/** There is one at a time: the page is in one group call at most. */
let group: GroupCall | null = null;

function groupShows(call: GroupCall): Promise<void> {
	const view: LockView = call.livekit ? { state: 'open', why: 'livekit' } : call.lock.view;
	if (view.state === 'locked') rememberLocked(call.lock.session);
	return shows(call.channelId, view);
}

/** The call of a group begins on this side. `here`, `cut`: what the page does about people (GroupHost). */
export function beginGroupLock(channelId: string, page: Pick<GroupHost, 'here' | 'cut'>): GroupLock {
	endGroupLock();
	const lock: GroupLock = new (brought().GroupLock)(channelId, me(), {
		...page,
		identity: callDevice(),
		lockedBefore: lockedWith().includes(`channel:${channelId}`),
		show: () => (group?.lock === lock ? groupShows(group) : undefined),
		recording(user, on) {
			recordsUnderLock({ userId: user, username: callSessionManager.get(channelId)?.participants.find(({ userId }) => userId === user)?.username }, on, channelId);
		}
	});
	group = { channelId, lock, clock: setInterval(() => lock.tick(), LOOK_MS), livekit: false, quiet() {} };
	if (get(recordedHere) === `group:${channelId}`) lock.recordsNow(true);
	return lock;
}

/** The lock of this group's call. null: this is no group, or this page is not in its call. */
export const groupLockOf = (channelId: string): GroupLock | null => (group?.channelId === channelId ? group.lock : null);

/** From now on the lock of the group's call is at this connection: it hears there who comes and goes, and hands out keys over it. What
 *  comes back belongs into the request to be let in. */
export function groupLockOver(socket: Socket): Promise<GroupCard> {
	const call = group;
	if (!call) return Promise.resolve(false);
	call.quiet();
	const { lock, channelId } = call, { id } = socket;
	const line: KeyLine = {
		say(to) {
			if (!socket.connected || socket.id !== id) return false; // it would wait, and then go out over another connection
			const all = Object.entries(to);
			for (let from = 0; from < all.length; from += MOST_AT_ONCE) socket.emit('call-keys', { sessionId: lock.session, to: Object.fromEntries(all.slice(from, from + MOST_AT_ONCE)) });
			return true;
		}
	};
	const here = (one: DeviceWords | null) => one?.channelId === channelId && typeof one.userId === 'string';
	const came = (one: DeviceWords) => { if (here(one) && one.socketId && one.socketId !== id) lock.joined(stableUserPrefix(one.userId!), one.socketId, one.lock); };
	const left = (one: DeviceWords) => { if (here(one)) lock.left(stableUserPrefix(one.userId!), one.socketIds ?? (one.socketId ? [one.socketId] : []), one.dropped === true); };
	const keys = (one: KeysCame) => { if (one?.sessionId === lock.session && one.userId && one.senderSocket) lock.heard(one.userId, one.senderSocket, one.words); };
	const listens: [string, (words: any) => void][] = [
		['group-call-participant-joined', came], ['group-call-device-joined', came],
		['group-call-participant-left', left], ['group-call-device-left', left], ['call-keys', keys]
	];
	for (const [event, listener] of listens) socket.on(event, listener);
	call.quiet = () => {
		for (const [event, listener] of listens) socket.off(event, listener);
		lock.drops(line);
		call.quiet = () => {};
	};
	lock.arrives(line);
	return lock.card();
}

/** The connection is gone, and the call may go on over another one. */
export const groupLockWaits = (): void => group?.quiet();

/** LiveKit takes over the call of this group, or has given it back. When this is done, the sign says so. */
export async function livekitCarries(channelId: string, on: boolean): Promise<void> {
	if (group?.channelId !== channelId || group.livekit === on) return;
	group.livekit = on;
	await groupShows(group);
}

/** The call of the group is over, or only the one of this channel. */
export function endGroupLock(channelId = group?.channelId): void {
	const call = group;
	if (!call || call.channelId !== channelId) return;
	group = null;
	clearInterval(call.clock);
	call.quiet();
	call.lock.end();
	void shows(call.channelId, null);
}

// --- both ---

recordedHere.subscribe((call) => {
	for (const [id, { lock }] of locks) lock.recordsNow(call === id);
	group?.lock.recordsNow(call === `group:${group.channelId}`);
});

/** What the person says to a call that waits for them. `callId` as in callSessionManager. */
export function answerLock(callId: string, what: 'talkAnyway' | 'tryAgain' | 'accept'): void { (locks.get(callId)?.lock ?? groupLockOf(callId))?.[what](); }

/** The description of this side's end of a connection of its own to somebody, signed under the lock of the call they are in. A voice
 *  room has none yet. `what`: the message it goes in. */
export function signed<Description extends object>(channelId: string | undefined, peer: string, what: string, description: Description): Promise<Description> {
	if (!channelId) return lockFor(peer).signed(what, description);
	return groupLockOf(channelId)?.signed(what, description, stableUserPrefix(peer)) ?? Promise.resolve(description);
}
/** Whether a description of their end may be used. */
export function taken(channelId: string | undefined, peer: string, what: string, description: object): Promise<boolean> {
	if (!channelId) return lockFor(peer).takes(what, description);
	return groupLockOf(channelId)?.takes(what, description, stableUserPrefix(peer)) ?? Promise.resolve(true);
}
