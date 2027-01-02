/**
 * callLocks.ts: which call has which lock, what the screens hear of it, and what becomes of a call that is not who it says it is.
 * Calls of two have one (callLock/callLock.ts), calls of groups (callLock/groupLock.ts), and voice rooms (callLock/roomLock.ts).
 */

import { get } from 'svelte/store';
import { tick } from 'svelte';
import type { Socket } from 'socket.io-client';
import { keyOfAccount } from './authSession';
import { callAccountId } from './callIdentity';
import type { CallLock, LockView, WhyWrong } from './callLock/callLock';
import type { GroupHost, GroupLock } from './callLock/groupLock';
import type { LockedWire, PieceLock } from './callLock/lockedWire';
import type { CallLockParts } from './callLock/parts';
import type { RoomLine, RoomLock } from './callLock/roomLock';
import { lineOf } from './callLine';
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
	if (get(recordedHere).includes(id)) lock.recordsNow(true);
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

// --- the calls of groups, and voice rooms ---

/** What the server says about the devices in the call of a group (group_calls.rs). */
interface DeviceWords { channelId?: string; userId?: string; socketId?: string; socketIds?: string[]; lock?: unknown; dropped?: boolean }
/** And about those in a voice room (voice_channels.rs). */
interface RoomWords extends DeviceWords { members?: DeviceWords[]; user?: DeviceWords; cards?: unknown }
/** What one of them says to this one. `lock`: its card, when it speaks here for the first time. */
interface KeysCame { sessionId?: string; userId?: string; senderSocket?: string; words?: unknown; lock?: unknown }
/** The server takes words for so many devices at once. */
const MOST_AT_ONCE = 128;
/** In a room the others forget who has left (roomLock.ts). Half of that time later this device comes back as a new one. */
const AWAY_MS = 300_000;

type Page = Pick<GroupHost, 'here' | 'cut'>;
interface ChannelCall {
	readonly channelId: string;
	readonly lock: GroupLock;
	/** The same one, when this is a voice room. */
	readonly room: RoomLock | null;
	readonly clock: ReturnType<typeof setInterval>;
	/** LiveKit carries it. That way has no lock yet, whatever the keys say. */
	livekit: boolean;
	/** Listens to the connection of now no longer. null: there is none. */
	quiet: (() => void) | null;
	/** When it had a connection for the last time. Once that is too long ago it stays so. */
	seenAt: number;
}
const channels = new Map<string, ChannelCall>();

function channelShows(call: ChannelCall): Promise<void> {
	const view: LockView = call.livekit ? { state: 'open', why: 'livekit' } : call.lock.view;
	if (view.state === 'locked' && !call.room) rememberLocked(call.lock.session);
	return shows(call.channelId, view);
}

function beginChannelLock(channelId: string, page: Page, isRoom: boolean): GroupLock {
	endChannelLock(channelId);
	const { GroupLock, RoomLock } = brought();
	const host: GroupHost = {
		...page,
		identity: callDevice(),
		// Nobody is asked in a voice room: people want to hear each other there first of all.
		lockedBefore: !isRoom && lockedWith().includes(`channel:${channelId}`),
		show: () => channelShows(call),
		recording(user, on) {
			recordsUnderLock({ userId: user, username: callSessionManager.get(channelId)?.participants.find(({ userId }) => userId === user)?.username }, on, channelId, isRoom ? 'channel' : 'group');
		}
	};
	const room = isRoom ? new RoomLock(channelId, me(), host) : null, lock: GroupLock = room ?? new GroupLock(channelId, me(), host);
	const call: ChannelCall = { channelId, lock, room, livekit: false, quiet: null, seenAt: Date.now(), clock: setInterval(() => {
		// The clock of a computer that sleeps stands still, and nobody tells it afterwards how long that was.
		if (call.quiet && Date.now() - call.seenAt < AWAY_MS) call.seenAt = Date.now();
		lock.tick();
	}, LOOK_MS) };
	channels.set(channelId, call);
	if (get(recordedHere).includes(channelId)) lock.recordsNow(true);
	return lock;
}

/** The call of a group begins on this side. The page is in one of them at most. `here`, `cut`: what it does about people (GroupHost). */
export function beginGroupLock(channelId: string, page: Page): GroupLock {
	for (const { channelId: other, room } of [...channels.values()]) if (!room) endChannelLock(other);
	return beginChannelLock(channelId, page, false);
}

/** The lock of a voice room, for who comes in or is back. It can be in several at once. */
export function roomLockFor(channelId: string, page: Page): GroupLock {
	const before = channels.get(channelId);
	return before?.room && Date.now() - before.seenAt < AWAY_MS ? before.lock : beginChannelLock(channelId, page, true);
}

/** The lock of this group's call, or of this voice room. null: this page is not in it. */
export const channelLockOf = (channelId: string): GroupLock | null => channels.get(channelId)?.lock ?? null;

/** From now on this lock is at this connection: it hears there who comes and goes, and hands out keys over it. What comes back belongs
 *  into the request to be let in. */
export function channelLockOver(channelId: string, socket: Socket): Promise<GroupCard> {
	const call = channels.get(channelId);
	if (!call) return Promise.resolve(false);
	call.quiet?.();
	const { lock, room } = call, { id } = socket, way = lineOf(socket);
	const says = (event: string, words: object): boolean => {
		if (!socket.connected || socket.id !== id) return false; // it would wait, and then go out over another connection
		socket.emit(event, words);
		return true;
	};
	const line: RoomLine = {
		say(to, first) {
			const all = Object.entries(to);
			for (let from = 0; from < all.length; from += MOST_AT_ONCE) {
				const some = Object.fromEntries(all.slice(from, from + MOST_AT_ONCE));
				if (!says('call-keys', { sessionId: lock.session, to: some, ...(room && first && { card: 1 }) })) return false;
				if (room) way.took(JSON.stringify(some).length);
			}
			return true;
		},
		wants: (of) => { says('voice-channel-cards', { channelId, of }); },
		hasRoom: (bytes) => way.hasRoom(bytes)
	};
	const about = (one: DeviceWords | null | undefined): one is DeviceWords => one?.channelId === channelId;
	/** [account, connection, what it says about itself], without this one. */
	const devices = (list: unknown): [string, string, unknown][] => (Array.isArray(list) ? list : [])
		.filter((one: DeviceWords | null) => one?.userId && one.socketId && one.socketId !== id).map((one) => [stableUserPrefix(one.userId), one.socketId, one.lock]);
	const came = (one: DeviceWords) => { if (about(one)) for (const device of devices([one])) lock.joined(...device); };
	const left = (one: DeviceWords) => { if (about(one) && one.userId) lock.left(stableUserPrefix(one.userId), one.socketIds ?? (one.socketId ? [one.socketId] : []), one.dropped === true); };
	const keys = (one: KeysCame) => { if (one?.sessionId === lock.session && one.userId && one.senderSocket) lock.heard(one.userId, one.senderSocket, one.words, one.lock); };
	const listens: [string, (words: any) => void][] = [['call-keys', keys], ...(room ? [
		['voice-channel-state', (one: RoomWords) => { if (about(one)) room.roster(devices(one.members)); }],
		['voice-channel-joined', (one: RoomWords) => came({ ...one?.user, channelId: one?.channelId })],
		['voice-channel-user-left', left],
		['voice-channel-cards', (one: RoomWords) => { if (about(one)) room.cards(one.cards); }]
	] : [
		['group-call-participant-joined', came], ['group-call-device-joined', came], ['group-call-participant-left', left], ['group-call-device-left', left]
	]) as [string, (words: any) => void][]];
	for (const [event, listener] of listens) socket.on(event, listener);
	const stop = room ? way.listen(() => room.goesOn()) : () => {};
	call.quiet = () => {
		for (const [event, listener] of listens) socket.off(event, listener);
		stop();
		lock.drops(line);
		call.quiet = null;
	};
	lock.arrives(line);
	return lock.card();
}

/** The connection is gone, and the call may go on over another one. */
export const channelLockWaits = (channelId: string): void => channels.get(channelId)?.quiet?.();

/** LiveKit takes over this call, or has given it back. When this is done, the sign says so. */
export async function livekitCarries(channelId: string, on: boolean): Promise<void> {
	const call = channels.get(channelId);
	if (!call || call.livekit === on) return;
	call.livekit = on;
	await channelShows(call);
}

/** This call of a group is over, or this page has left the voice room. */
export function endChannelLock(channelId: string): void {
	const call = channels.get(channelId);
	if (!call) return;
	channels.delete(channelId);
	clearInterval(call.clock);
	call.quiet?.();
	call.lock.end();
	void shows(channelId, null);
}
export function endChannelLocks(): void { for (const channelId of [...channels.keys()]) endChannelLock(channelId); }

// --- all of them ---

recordedHere.subscribe((ids) => {
	for (const [id, { lock }] of [...locks, ...channels]) lock.recordsNow(ids.includes(id));
});

/** What the person says to a call that waits for them. `callId` as in callSessionManager. */
export function answerLock(callId: string, what: 'talkAnyway' | 'tryAgain' | 'accept'): void { (locks.get(callId)?.lock ?? channelLockOf(callId))?.[what](); }

/** The description of this side's end of a connection of its own to somebody, signed under the lock of the call they are in. `what`:
 *  the message it goes in. */
export function signed<Description extends object>(channelId: string | undefined, peer: string, what: string, description: Description): Promise<Description> {
	if (!channelId) return lockFor(peer).signed(what, description);
	return channelLockOf(channelId)?.signed(what, description, stableUserPrefix(peer)) ?? Promise.resolve(description);
}
/** Whether a description of their end may be used. */
export function taken(channelId: string | undefined, peer: string, what: string, description: object): Promise<boolean> {
	if (!channelId) return lockFor(peer).takes(what, description);
	return channelLockOf(channelId)?.takes(what, description, stableUserPrefix(peer)) ?? Promise.resolve(true);
}
