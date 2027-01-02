/**
 * callLocks.ts: which call has which lock (callLock/callLock.ts), what the screens hear of it, and what becomes of a call that is
 * not who it says it is. Calls of two have one. Groups and voice rooms have none yet.
 */

import { get } from 'svelte/store';
import { tick } from 'svelte';
import { keyOfAccount } from './authSession';
import { callAccountId } from './callIdentity';
import type { CallLock, WhyWrong } from './callLock/callLock';
import type { LockedWire } from './callLock/lockedWire';
import type { CallLockParts } from './callLock/parts';
import { recordedHere, recordsUnderLock } from './callRecordingPresence';
import { callSessionManager } from './callSessionManager';
import { directCallSessionId, wabidbDmSessionKey } from './callSessionTypes';
import { callLockViews, incomingCall } from './callingStateStores';
import { callDevice } from './e2ee';
import { scriptLater } from './loadLater';
import { stableUserPrefix } from './pictureStreams';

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
incomingCall.subscribe((ring) => { if (ring && !ring.channelId) void bringLocks().catch(() => undefined); });

let forged: (peer: string, why: WhyWrong) => void = () => {};
/** The one thing to do about a call that is not with whom it says: to end it. */
export function whenForged(then: typeof forged): void { forged = then; }

/** With whom a call of this account was locked on this device before. An open one with them asks first. */
const LOCKED_WITH = 'wabi.calls.locked', MOST_KEPT = 300;
function lockedWith(): string[] {
	const key = keyOfAccount(LOCKED_WITH);
	try {
		const list: unknown = JSON.parse((key && localStorage.getItem(key)) || '[]');
		return Array.isArray(list) ? list.filter((one): one is string => typeof one === 'string') : [];
	} catch { return []; }
}
function rememberLocked(user: string): void {
	const key = keyOfAccount(LOCKED_WITH), before = lockedWith();
	if (!key || before.includes(user)) return;
	try { localStorage.setItem(key, JSON.stringify([...before, user].slice(-MOST_KEPT))); } catch { /* then the next open call does not ask */ }
}

/** A call of two begins on this side. */
export function beginLock(peer: string, part: 'caller' | 'called'): CallLock {
	endLock(); // one at a time
	const id = directCallSessionId(peer), me = stableUserPrefix(String(callAccountId())), other = stableUserPrefix(peer);
	const lock = new (brought().CallLock)(wabidbDmSessionKey(me, other), me, other, part, {
		identity: callDevice(),
		lockedBefore: lockedWith().includes(other),
		show(view) {
			callLockViews.update((views) => ({ ...views, [id]: view }));
			if (view.state === 'locked') rememberLocked(other);
			if (view.state === 'wrong') forged(peer, view.why as WhyWrong);
			return tick();
		},
		recording(on) {
			recordsUnderLock({ userId: other, username: callSessionManager.get(id)?.participants.find(({ userId }) => userId === peer)?.username }, on);
		}
	});
	if (get(recordedHere) === id) lock.recordsNow(true);
	locks.set(id, { lock, clock: setInterval(() => lock.tick(), LOOK_MS) });
	return lock;
}

/** The lock of the call with this person that goes on now. None is made on the way: where there is none, the call is over. */
export function lockFor(peer: string): CallLock {
	const now = locks.get(directCallSessionId(peer));
	if (!now) throw new DOMException('This call is over', 'AbortError');
	return now.lock;
}

/** Whether what they say about their end of a connection may be used (callLock.ts). In a call that is over nothing may. */
export const takesFrom = async (peer: string, what: string, description: object): Promise<boolean> =>
	await locks.get(directCallSessionId(peer))?.lock.takes(what, description) ?? false;

/** What its relay and its lane take for the connection (lockedWire.ts). `anew`: both have to begin again. */
export const lockedLine = (under: unknown, lock: CallLock, anew: () => void): LockedWire => new (brought().LockedWire)(under, lock, anew);

/** The call of two is over. */
export function endLock(): void {
	for (const { lock, clock } of locks.values()) { clearInterval(clock); lock.end(); }
	locks.clear();
	if (Object.keys(get(callLockViews)).length) callLockViews.set({});
}

recordedHere.subscribe((call) => { for (const [id, { lock }] of locks) lock.recordsNow(call === id); });

/** What the person says to a call that waits for them. `callId` as in callSessionManager. */
export function answerLock(callId: string, what: 'talkAnyway' | 'tryAgain' | 'accept'): void { locks.get(callId)?.lock[what](); }
