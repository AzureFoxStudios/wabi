/**
 * channelStore.ts
 * Svelte store and helpers for Wabi channel state.
 */

import { writable, get } from 'svelte/store';
import type { Socket } from 'socket.io-client';
import type { Channel } from './socket-types';
import { socket, connected } from './socketConnection';
import { getSocket } from './socketConnection';
import { getWabiDB } from '$lib/wabidb';
import { createChannelApi, deleteChannelApi, type DeletedRoom } from './api';
import type { NewRoomAccess } from './api/types';
import { ensureChannelMembership } from './api/channelAccess';
import { accountTokenSubject, API_TIMEOUT_MS } from './apiRequest';
import { lineFailed } from './channelMembership';
import { getAuthToken, getStoredDbUserId, getStoredUsername, authSessionGeneration, onAuthSessionCleared } from './authSession';
import { getServerUrl } from './serverUrl';
import { accountPreferenceKey } from './openingSurfacePreference';
import { showToast } from './toast';
import { _ } from './i18n';
import { sharedReorderBatch } from './channelReorder';
import { markNotOpened } from './roomsNotOpened';
import { captureGroupAccess, groupMembership } from './groupAccess';
import { holdsChat, isLiveRoom } from './channelTypes';
import { insideRoom, roomsInView, sendAway } from './historyRuns';
import { centerDmChannelId, selectedDmChannelId } from './layoutStoreStates';
import { parseRetentionTimeline } from './messageRetentionTimeline';
import { roomRetention } from './retentionDisplay';

export const channels = writable<Channel[]>([]);
export const pinnedChannels = writable<Channel[]>([]);
/** Stands in for the open room until the server's list arrives; a real room has it as its id only on old servers. */
export const NO_ROOM_YET = 'general';
export const currentChannel = writable<string>(NO_ROOM_YET);

/** Whose window this is. Each window has a sign-in of its own; what the browser remembers is shared by all of them. */
const accountHere = (): string | number | null => accountTokenSubject(getAuthToken()) ?? (getStoredDbUserId() || getStoredUsername());

function lastChannelStorageKey(): string {
	return accountPreferenceKey('last-channel', getServerUrl(), accountHere() || 'guest');
}
const hydratedVoicePolicies = new Set<string>();
/** Voice rooms whose rules the server refused: not joined. Asked again once they are. */
const refusedVoicePolicies = new Set<string>();
function forgetVoicePolicies(): void {
	hydratedVoicePolicies.clear();
	refusedVoicePolicies.clear();
}
onAuthSessionCleared(forgetVoicePolicies);

export function readLastChannel(): string | null {
	if (typeof localStorage === 'undefined') return null;
	try {
		const value = localStorage.getItem(lastChannelStorageKey());
		return value?.trim() || null;
	} catch {
		return null;
	}
}

export function persistLastChannel(channelId: string): void {
	try { localStorage.setItem(lastChannelStorageKey(), channelId); }
	catch { /* best-effort UI preference */ }
}

/** This window goes to another room by itself. Where to begin next time is shared by all windows, so that only changes when its own room is gone. */
export function moveOnTo(channelId: string): void {
	currentChannel.set(channelId);
	if (!getChannelById(readLastChannel())) persistLastChannel(channelId);
}

export const channelLoadedArchives = writable<Record<string, Set<string>>>({});
export const channelAvailableArchives = writable<Record<string, string[]>>({});
export const channelLoadingOlder = writable<Record<string, boolean>>({});

function getChannelById(channelId: string | null | undefined): Channel | undefined {
	if (!channelId) return undefined;
	return get(channels).find((c) => c.id === channelId);
}

function updatePinnedChannels(): void {
	const allChannels = get(channels);
	pinnedChannels.set(allChannels.filter((channel) => channel.pinnedBy && channel.pinnedBy.length > 0));
}

function voicePolicyKey(channelId: string): string {
	return JSON.stringify([getServerUrl(), accountHere(), authSessionGeneration(), channelId]);
}

/**
 * How often the live connection has said how long a room keeps its messages, or the rules of a voice room. It speaks in
 * order, so what it said since a question went out is newer than the answer, also when it is the same as before.
 */
const saidLive = new Map<string, number>();
type Told = 'time' | 'rules';
const timesSaid = (what: Told, channelId: string): number => saidLive.get(`${what} ${channelId}`) ?? 0;
export function _saidLive(what: Told, channelId: string): void { saidLive.set(`${what} ${channelId}`, timesSaid(what, channelId) + 1); }

export async function fetchVoicePolicy(channelId: string): Promise<void> {
	const serverUrl = getServerUrl();
	const token = getAuthToken();
	if (!token) return;
	const key = voicePolicyKey(channelId);
	if (hydratedVoicePolicies.has(key) || refusedVoicePolicies.has(channelId)) return;
	hydratedVoicePolicies.add(key);
	const before = timesSaid('rules', channelId);
	try {
		const response = await fetch(`${serverUrl}/api/voice-policy/${encodeURIComponent(channelId)}`, {
			method: 'GET',
			credentials: 'include',
			headers: { Authorization: `Bearer ${token}` }
		});
		if (response.status === 403 && key === voicePolicyKey(channelId)) {
			hydratedVoicePolicies.delete(key);
			refusedVoicePolicies.add(channelId);
			return;
		}
		if (!response.ok) throw new Error(`voice policy fetch failed (${response.status})`);
		const payload = await response.json() as { voiceSettings?: Channel['voiceSettings'] };
		if (key !== voicePolicyKey(channelId) || token !== getAuthToken()) { hydratedVoicePolicies.delete(key); return; }
		if (payload.voiceSettings && timesSaid('rules', channelId) === before) {
			channels.update((list) => list.map((channel) =>
				channel.id === channelId ? { ...channel, voiceSettings: payload.voiceSettings } : channel
			));
		}
	} catch (error) {
		hydratedVoicePolicies.delete(key);
		console.warn('[channelStore] Failed to hydrate voice policy:', channelId, error);
	}
}

/** Voice policy is Authority-owned and restart-safe. Hydrate it independently
 * of legacy channel rows until the policy moves into WabiDB proper. */
channels.subscribe((list) => {
	// A room that was taken away and came back is asked about again.
	for (const id of refusedVoicePolicies) if (!list.some((channel) => channel.id === id)) refusedVoicePolicies.delete(id);
	for (const channel of list) {
		// The server tells its rules only to those who have joined.
		if (channel.type === 'voice' && channel.joined !== false) void fetchVoicePolicy(channel.id);
	}
});

/** Let into a voice room: from here on the server tells its rules. */
const onVoiceAdmitted = (payload: { channelId?: string }) => {
	const id = payload?.channelId;
	if (!id || policyContext !== voicePolicyKey('')) return;
	refusedVoicePolicies.delete(id);
	channels.update((list) => list.map((channel) => channel.id === id && channel.type === 'voice' ? { ...channel, joined: true } : channel));
};

/** SocketManager already carries the general channel-updated surface, but voice
 * policy currently lives outside the WabiDB channel row. Converge its dedicated
 * broadcast here, in the module that owns the separate hydration lifecycle. */
let policySocket: Socket | null = null;
let policyContext = "";
const onVoicePolicyBroadcast = (payload: { channelId?: string; voiceSettings?: Channel['voiceSettings'] }) => {
	if (!payload?.channelId || !payload.voiceSettings || policyContext !== voicePolicyKey("")) return;
	hydratedVoicePolicies.add(voicePolicyKey(payload.channelId));
	_saidLive('rules', payload.channelId);
	channels.update((list) => list.map((channel) =>
		channel.id === payload.channelId ? { ...channel, voiceSettings: payload.voiceSettings } : channel
	));
};
socket.subscribe((next) => {
	if (policySocket === next) return;
	policySocket?.off('channel-updated', onVoicePolicyBroadcast);
	policySocket?.off('voice-channel-admitted', onVoiceAdmitted);
	policySocket = next;
	policyContext = voicePolicyKey("");
	forgetVoicePolicies();
	policySocket?.on('channel-updated', onVoicePolicyBroadcast);
	policySocket?.on('voice-channel-admitted', onVoiceAdmitted);
});

/** A live room nobody here is inside of: this person stands at its door, where nothing is asked for (liveVisit.ts). */
export function atLiveDoor(channelId: string): boolean {
	const room = getChannelById(channelId);
	return Boolean(room && holdsChat(room) && isLiveRoom(room)) && !insideRoom(channelId);
}

/** Questions about a room that the server answers only to its members, and that wait for this person to be one. */
const untilLetIn = new Map<string, (() => void)[]>();
async function becomeMember(channelId: string, timeoutMs?: number): Promise<void> {
	await ensureChannelMembership(channelId, timeoutMs);
	const waiting = untilLetIn.get(channelId) ?? [];
	untilLetIn.delete(channelId);
	for (const goOn of waiting) goOn();
}

/**
 * Asks about a room what only its members are told; `ask` gives null for a refusal. On a first visit the server is just
 * letting this person in, or they still stand at the door of a live room: then it is asked once more when they are in.
 */
export async function askAsMember<T>(channelId: string, ask: () => Promise<T | null>, refused?: () => void): Promise<T | null> {
	const letIn = new Promise<void>((goOn) => { untilLetIn.set(channelId, [...(untilLetIn.get(channelId) ?? []), goOn]); });
	const answer = await ask();
	if (answer !== null) return answer;
	refused?.();
	await letIn;
	return ask();
}

/** For what hangs on a room besides its words, as its whiteboard: only members get it, and nobody becomes one at the door of a live room. */
export async function enterForBoard(channelId: string): Promise<void> {
	if (atLiveDoor(channelId)) await becomeMember(channelId).catch(() => {});
}

interface Refusal {
	why: unknown;
	/** Nobody said no. The answer got lost, or the server did not get to it, as in the moment when everybody comes back to it. */
	later: boolean;
}

/** When each room was last asked for on a connection, counted in askings. Whoever began before that gets what comes of it. */
const askedFor = new WeakMap<object, Map<string, number>>();
let askings = 0;

/** One question. Null: this person is in, or it is not for this connection to ask any more. */
async function askToJoin(channelId: string, timeoutMs: number): Promise<Refusal | null> {
	const sock = getSocket();
	if (!sock || !channelId || atLiveDoor(channelId)) return null;
	const began = ++askings;
	const socketId = sock.id;
	let hasAccess: () => boolean;
	try { hasAccess = captureGroupAccess(channelId); }
	catch { return { why: new Error('You no longer have access to this group'), later: false }; }
	try {
		await becomeMember(channelId, timeoutMs);
		// Out of a live room again while the server was letting them in: then its words are not asked for.
		if (hasAccess() && getSocket() === sock && (!socketId || sock.id === socketId) && !atLiveDoor(channelId)) {
			markNotOpened(channelId, false);
			// Let in, for every view of the room: none of them has to go on asking.
			asking.delete(channelId);
			const asked = askedFor.get(sock) ?? new Map<string, number>();
			if ((asked.get(channelId) ?? 0) < began) {
				askedFor.set(sock, asked.set(channelId, ++askings));
				sock.emit('join-channel', channelId);
			}
		}
		return null;
	} catch (why) {
		const later = lineFailed(why);
		// The line went down on the way: the room says so itself, and is asked for again when it is back.
		return getSocket() !== sock || sock.id !== socketId || (later && sock.connected === false) ? null : { why, later };
	}
}

/** Rooms on screen: in the middle, in a panel beside it, in a window of their own. */
export const roomsOnScreen = (): string[] =>
	[...new Set([get(currentChannel), ...roomsInView(), get(centerDmChannelId), get(selectedDmChannelId)])].filter((id): id is string => Boolean(id));

/** In milliseconds: when a room is asked for again, how long that may grow, and after how long the person hears about it. */
export const askingAgain = { first: 2_000, longest: 60_000, say: 10_000 };
/** The newest asking for each room that goes on by itself. An older one gives way to it. */
const asking = new Map<string, object>();

/** Words of this person that need a room to find out what became of them: whether there are any, and that it does not open. Set by unsentMessages.ts, which imports this module. */
let words = { wait: (_channelId: string): boolean => false, noWay: (_channelId: string): void => {} };
export function whenWordsWait(them: typeof words): void { words = them; }

/**
 * Ask the server for a room: what was said there last, and what is said from now on. While the room is on screen, or
 * words of this person wait for it, it is asked until there is an answer, for nothing said there gets here before that.
 * `once`: whoever asks has a button to try again, beside views that may go on asking. False when the server did not let
 * this person in; they have been told why. After a lost connection the rooms on screen are asked for again by themselves.
 * At the door of a live room nothing is asked: its words come once somebody goes in.
 */
export async function joinChannel(channelId: string, once = false): Promise<boolean> {
	const sock = getSocket();
	const socketId = sock?.id;
	const mine = {};
	const began = Date.now();
	const wasListed = Boolean(getChannelById(channelId));
	/** Deleted or closed meanwhile: nobody wants it any more, and nobody has to hear about it. */
	const gone = () => wasListed && !getChannelById(channelId);
	const onScreen = () => roomsOnScreen().includes(channelId);
	const newest = () => asking.get(channelId) === mine && getSocket() === sock && sock?.id === socketId && !gone();
	const wanted = () => newest() && (onScreen() || words.wait(channelId));
	if (!once) asking.set(channelId, mine);
	if (sock) markNotOpened(channelId, false);
	try {
		let said = false;
		// A line that is too slow for the first try gets twice the time after that.
		for (let pause = askingAgain.first, time = API_TIMEOUT_MS; ; pause = Math.min(pause * 2, askingAgain.longest), time = 2 * API_TIMEOUT_MS) {
			const refusal = await askToJoin(channelId, time);
			if (!refusal) return true;
			/** Nobody is looking at it, and it was asked only for words that wait for it. Those say themselves what became of them. */
			const unseen = !once && !onScreen() && words.wait(channelId);
			if (!refusal.later || gone()) words.noWay(channelId);
			if (gone()) return true;
			if (once || !refusal.later) {
				markNotOpened(channelId);
				if (!unseen) showToast(refusal.later ? get(_)('messages.room_no_answer') : refusal.why instanceof Error ? refusal.why.message : 'Could not open channel', 'error');
				return false;
			}
			if (!wanted()) {
				// Not on screen any more, or not yet: nobody asks again, so the room says that nothing came.
				if (newest()) markNotOpened(channelId);
				return true;
			}
			if (!said && onScreen() && Date.now() - began >= askingAgain.say) { said = true; void sayBehind(channelId); }
			await new Promise((goOn) => setTimeout(goOn, pause * (1 + Math.random() / 4)));
			if (!wanted()) return true;
		}
	} finally { if (asking.get(channelId) === mine) asking.delete(channelId); }
}

/** A room with nothing on screen says it itself (ChatMessagesPane). One that shows messages, if only their own, looks as if they were all. */
async function sayBehind(channelId: string, words: 'room_behind' | 'did_not_open' = 'room_behind'): Promise<void> {
	markNotOpened(channelId);
	const { _showsSomething } = await import('./messagePagination');
	if (_showsSomething(channelId)) showToast(get(_)(`messages.${words}`), 'warning');
}

/** The server let this person in, and then the messages did not come: it had trouble with them, or takes its yes back. A live room is over with that. */
export function _didNotOpen(channelId: string): void {
	if (insideRoom(channelId)) {
		sendAway(channelId);
		showToast(get(_)('messages.did_not_open'), 'error');
	} else if (roomsOnScreen().includes(channelId)) void sayBehind(channelId, 'did_not_open');
	else markNotOpened(channelId);
}

export function switchChannel(channelId: string): void {
	if (!channelId) return;
	if (!groupMembership.acceptsContent(channelId)) return;
	persistLastChannel(channelId);
	if (get(currentChannel) !== channelId) currentChannel.set(channelId);
	void joinChannel(channelId);
}

export type CreateableChannelType = 'text' | 'announcement' | 'voice' | 'forum' | 'gallery' | 'wiki' | 'stage' | 'lore' | 'planning' | 'reception' | 'category';

export async function createChannel(
	channelName: string,
	description?: string,
	channelType: CreateableChannelType = 'text',
	forceSpoiler?: boolean,
	assetStorage?: boolean,
	parentId?: string | null,
	/** Let AI in. `refused` hears why when the channel was made without it. */
	ai?: { refused: (why: string) => void },
	/** Who may open it. `ignored` hears that an older server made it open to everybody. */
	access?: NewRoomAccess & { ignored: () => void }
): Promise<string | null> {
	try {
		const created = await createChannelApi(channelName, channelType, description, forceSpoiler, assetStorage ?? channelType === 'lore', parentId, Boolean(ai), access);
		if (created?.id) {
			const nestedParent = created.parent_id || (parentId && parentId.trim() ? parentId.trim() : undefined) || undefined;
			const next: Channel = {
				id: created.id,
				name: created.name || channelName,
				createdAt: Date.now(),
				type: (created.channel_type || channelType || 'text') as Channel['type'],
				...(created.description ? { description: created.description } : {}),
				...(created.force_spoiler != null ? { forceSpoiler: created.force_spoiler } : {}),
				...(created.autoDeleteAfter !== undefined ? { autoDeleteAfter: created.autoDeleteAfter } : {}),
				...(nestedParent ? { parentId: nestedParent } : {})
			} as Channel;
			channels.update((list) => list.some((c) => c.id === next.id)
				? list.map((c) => (c.id === next.id ? { ...c, ...next } : c))
				: [...list, next]);
			_updatePinnedChannels();
			if (created.ai_refused) ai?.refused(created.ai_refused);
			if ((access?.minRole && access.minRole !== 'open' && created.min_role !== access.minRole) || (access?.roleIds?.length && created.role_ids?.length !== access.roleIds.length) || (access?.aiSpace && created.ai_space !== access.aiSpace)) access.ignored();
			return created.id;
		}
		return null;
	} catch (e) {
		console.error('[channelStore] Failed to create channel:', e);
		throw e;
	}
}

export function createBreakoutRooms(parentChannelId: string, roomCount = 2, autoAssign = true): void {
	const sock = getSocket(); if (!sock) return;
	sock.emit('create-breakout-rooms', { parentChannelId, roomCount, autoAssign });
}
export function closeBreakoutRooms(parentChannelId: string): void { const sock = getSocket(); if (sock) sock.emit('close-breakout-rooms', { parentChannelId }); }
export function moveUserToBreakout(parentChannelId: string, targetUserId: string, toChannelId: string): void { const sock = getSocket(); if (sock) sock.emit('move-user-to-breakout', { parentChannelId, targetUserId, toChannelId }); }
export function moveUserToVoiceChannel(targetUserId: string, toChannelId: string): void { const sock = getSocket(); if (sock) sock.emit('move-user-to-voice-channel', { targetUserId, toChannelId }); }
export function kickVoiceMember(channelId: string, targetUserId: string): void { const sock = getSocket(); if (sock) sock.emit('voice-channel-kick', { channelId, targetUserId }); }
export function createThread(parentChannelId: string, name: string, options?: { description?: string; isPrivate?: boolean; }): void { const sock = getSocket(); if (sock) sock.emit('create-thread', { parentChannelId, name, ...options }); }

export function descendantIds(all: Channel[], channelId: string): Set<string> {
	const out = new Set<string>();
	const stack = [channelId];
	while (stack.length > 0) {
		const cur = stack.pop()!;
		for (const ch of all) {
			if (ch.parentId === cur && !out.has(ch.id)) { out.add(ch.id); stack.push(ch.id); }
		}
	}
	return out;
}

/** Rooms that are being deleted from here. The live connection can say so before the answer is back. */
const deleting = new Set<string>();
export const _isDeleting = (channelId: string): boolean => deleting.has(channelId);

export async function deleteChannel(channelId: string, options: { preserveChildren?: boolean } = {}): Promise<DeletedRoom> {
	deleting.add(channelId);
	try {
		const deleted = await deleteChannelApi(channelId, options);
		const removedIds = descendantIds(get(channels), channelId);
		removedIds.add(channelId);
		if (options.preserveChildren) {
			// Match the server: only the deleted room's direct children move to
			// the top level; deeper rooms keep their parent (a breakout stays
			// under its voice room, a nested folder keeps its rooms).
			channels.update((list) => list.map((channel) => channel.parentId === channelId ? { ...channel, parentId: undefined } : channel));
			removedIds.clear(); removedIds.add(channelId);
		}
		const remaining = get(channels).filter((channel) => !removedIds.has(channel.id));
		channels.set(remaining); _updatePinnedChannels();
		if (removedIds.has(get(currentChannel))) {
			const fallback = remaining.find((channel) => channel.type !== 'dm' && channel.type !== 'group') || remaining[0];
			if (fallback) switchChannel(fallback.id);
		}
		return deleted;
	} catch (e) {
		console.error('[channelStore] Failed to delete channel:', e);
		throw e;
	} finally {
		deleting.delete(channelId);
	}
}

export async function pinChannel(channelId: string): Promise<void> {
	const sock = getSocket(); if (!sock) return;
	const db = getWabiDB(); const online = get(connected);
	if (db && !online) { await db.enqueue({ scopeId: 'corechat', type: 'pin-channel', payload: { channelId } }); return; }
	sock.emit('pin-channel', { channelId });
}
export async function unpinChannel(channelId: string): Promise<void> {
	const sock = getSocket(); if (!sock) return;
	const db = getWabiDB(); const online = get(connected);
	if (db && !online) { await db.enqueue({ scopeId: 'corechat', type: 'unpin-channel', payload: { channelId } }); return; }
	sock.emit('unpin-channel', { channelId });
}

export function reorderChannels(requested: { id: string; position: number; parentId: string | null }[]): void {
	// One private conversation in the batch makes the server refuse all of it.
	const orders = sharedReorderBatch(requested, get(channels));
	if (orders.length === 0) return;
	const before = new Map(get(channels).filter(ch => orders.some(o => o.id === ch.id)).map(ch => [ch.id, { position: ch.position, parentId: ch.parentId }]));
	channels.update(list => list.map(ch => {
		const order = orders.find(o => o.id === ch.id);
		return order ? { ...ch, position: order.position, parentId: order.parentId ?? undefined } : ch;
	}));
	const sock = getSocket();
	if (!sock) return;
	pendingReorders.push({ orders, before });
	sock.emit('reorder-channels', { channels: orders });
}

/** Batches sent with `reorder-channels` and not yet answered, oldest first; the server answers them in order. */
const pendingReorders: { orders: { id: string; position: number; parentId: string | null }[]; before: Map<string, { position?: number; parentId?: string }> }[] = [];

/** `channels-reordered` echoed one of this client's batches: it is the truth now. */
export function settlePendingReorder(echoed: { id: string; position?: number; parentId?: string | null }[]): void {
	const at = pendingReorders.findIndex(p => p.orders.length === echoed.length &&
		p.orders.every(o => echoed.some(e => e.id === o.id && e.position === o.position && (e.parentId ?? null) === o.parentId)));
	if (at >= 0) pendingReorders.splice(at, 1);
}

/** A full channel list from the server replaces whatever was in flight (e.g. after a reconnect). */
export function _resetPendingReorders(): void { pendingReorders.length = 0; }

/** The server refused the oldest batch (`reorder-channels-error`) and wrote nothing: undo it locally. */
export function rejectPendingReorder(): void {
	const pending = pendingReorders.shift();
	if (!pending) return;
	channels.update(list => list.map(ch => {
		const order = pending.orders.find(o => o.id === ch.id);
		const previous = pending.before.get(ch.id);
		// Leave a row alone if something newer has already moved it again.
		if (!order || !previous || ch.position !== order.position || (ch.parentId ?? null) !== order.parentId) return ch;
		return { ...ch, position: previous.position, parentId: previous.parentId };
	}));
}

function retentionWireValue(value: string | number | null): string {
	if (value === null) return 'forever';
	if (typeof value === 'number') return `${Math.max(1, Math.round(value))}ms`;
	const trimmed = value.trim();
	return trimmed || 'forever';
}

/** Asks how long a room keeps its messages, or with `change` for another time. Half a minute at most. */
function askRetention(channelId: string, change?: string): Promise<Response> {
	const headers: Record<string, string> = { Authorization: `Bearer ${getAuthToken()}` };
	return fetch(`${getServerUrl()}/api/channels/${encodeURIComponent(channelId)}/retention`, {
		...(change ? { method: 'PUT', body: JSON.stringify({ retention: change }) } : {}),
		credentials: 'include',
		headers: change ? { ...headers, 'Content-Type': 'application/json' } : headers,
		signal: AbortSignal.timeout?.(30_000)
	});
}

/** `unknown` is no "no": the request went out and no answer came back, so the server may have saved it. */
async function persistRetentionChoice(channelId: string, value: string | number | null): Promise<'saved' | 'not saved' | 'unknown'> {
	if (!getAuthToken() || (typeof navigator !== 'undefined' && navigator.onLine === false)) return 'not saved';
	try {
		const response = await askRetention(channelId, retentionWireValue(value));
		if (response.ok) return 'saved';
		console.warn(`[channelStore] The message lifetime was not saved (${response.status}):`, await response.text().catch(() => ''));
		// A proxy that gives up says so with 502 to 504, while the server behind it may still be at it.
		return response.status >= 500 ? 'unknown' : 'not saved';
	} catch (error) {
		console.warn('[channelStore] No answer about the new message lifetime:', error);
		return 'unknown';
	}
}

/** The time the server keeps for a room now, as in its row (null: nothing goes by itself). Undefined: it does not say. */
async function readRetentionChoice(channelId: string): Promise<string | null | undefined> {
	try {
		const response = await askRetention(channelId);
		const label = response.ok ? parseRetentionTimeline(await response.json())?.at(-1)?.label : undefined;
		return label === 'forever' ? null : label;
	} catch {
		return undefined;
	}
}

/**
 * Asks the server for another time and then shows what holds. When that is not the new one the person
 * has been told. The live connection speaks in order, so what it said meanwhile is newer than an
 * answer that comes now.
 */
async function changeLifetime(channelId: string, value: string | number | null): Promise<'saved' | 'not saved' | 'unknown'> {
	const context = voicePolicyKey(channelId);
	const before = getChannelById(channelId)?.autoDeleteAfter;
	const said = timesSaid('time', channelId);
	let answer = await persistRetentionChoice(channelId, value);
	if (answer !== 'not saved') {
		let held = answer === 'saved' ? value : await readRetentionChoice(channelId);
		if (context !== voicePolicyKey(channelId)) return 'unknown';
		const told = getChannelById(channelId)?.autoDeleteAfter;
		if (told !== before || timesSaid('time', channelId) !== said) held = told;
		// With no answer at all the room shows no time until the server says one.
		channels.update((list) => list.map((ch) => ch.id === channelId ? { ...ch, autoDeleteAfter: held as Channel['autoDeleteAfter'] } : ch));
		if (answer === 'unknown' && held !== undefined) answer = roomRetention({ autoDeleteAfter: held }) === roomRetention({ autoDeleteAfter: value }) ? 'saved' : 'not saved';
	}
	if (answer !== 'saved') showToast(get(_)(answer === 'unknown' ? 'messages.time_unknown' : 'messages.time_not_saved'), 'error');
	return answer;
}

/** The newest pick of a time for each room. They go to the server one after the other, or an earlier one could win over a later one. */
const lifetimePicks = new Map<string, { done: Promise<unknown> }>();
/** `skipped`: another one was picked while this one waited, or whoever picked it is not signed in here any more. */
function pickLifetime(channelId: string, value: string | number | null): Promise<'saved' | 'not saved' | 'unknown' | 'skipped'> {
	const room = voicePolicyKey(channelId);
	const earlier = lifetimePicks.get(room)?.done;
	const mine = {} as { done: Promise<unknown> };
	lifetimePicks.set(room, mine);
	const done = (async () => {
		await earlier;
		try { return lifetimePicks.get(room) === mine && room === voicePolicyKey(channelId) ? await changeLifetime(channelId, value) : 'skipped' as const; }
		finally { if (lifetimePicks.get(room) === mine) lifetimePicks.delete(room); }
	})();
	mine.done = done;
	return done;
}

/** The rules as they are now, or why the server refuses. Null: no answer came, so they may be saved or not. */
async function persistVoicePolicy(channelId: string, value: NonNullable<Channel['voiceSettings']>): Promise<{ now: Channel['voiceSettings'] } | { why: string } | null> {
	const token = getAuthToken();
	if (!token) return { why: 'Sign in again before changing voice settings.' };
	try {
		const response = await fetch(`${getServerUrl()}/api/voice-policy/${encodeURIComponent(channelId)}`, {
			method: 'PUT',
			credentials: 'include',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ voiceSettings: value }),
			signal: AbortSignal.timeout?.(30_000)
		});
		const data = await response.json().catch(() => ({}));
		// Saved, and the end of the answer got lost: then the room has what was sent.
		if (response.ok) return { now: data.voiceSettings ?? { ...getChannelById(channelId)?.voiceSettings, ...value } };
		return data.error || response.status < 500 ? { why: data.error || `Voice settings could not be saved (${response.status}).` } : null;
	} catch (error) {
		console.warn('[channelStore] No answer about the new voice settings:', error);
		return null;
	}
}

/** The newest save of the rules of each voice room. They go one after the other as well, or an earlier one could win over a later one. */
const ruleSaves = new Map<string, Promise<unknown>>();
/** Saves the rules of a voice room and shows what holds then. A refusal has been said. Null: whoever changed them is not signed in here any more. */
function saveRules(channelId: string, value: NonNullable<Channel['voiceSettings']>): Promise<'saved' | 'not saved' | 'unknown' | null> {
	const room = voicePolicyKey(channelId);
	const earlier = ruleSaves.get(room);
	const isCurrent = () => room === voicePolicyKey(channelId);
	const done = (async () => {
		await earlier;
		if (!isCurrent()) return null;
		const before = timesSaid('rules', channelId);
		const answer = await persistVoicePolicy(channelId, value);
		if (!isCurrent()) return null;
		if (!answer) return 'unknown';
		if ('why' in answer) { showToast(answer.why, 'error'); return 'not saved'; }
		hydratedVoicePolicies.add(room);
		if (timesSaid('rules', channelId) === before) channels.update((list) => list.map((ch) => (ch.id === channelId ? { ...ch, voiceSettings: answer.now } : ch)));
		return 'saved';
	})();
	ruleSaves.set(room, done);
	void done.finally(() => { if (ruleSaves.get(room) === done) ruleSaves.delete(room); });
	return done;
}

/**
 * The saves of a room over the live line that have no answer yet, oldest first: what was `typed` in each, and what the
 * server `said` last about it. The list shows what was typed at once, and the server's word again when nothing comes of it.
 * They go one after the other, so that an answer belongs to one of them. Another room does not wait for them.
 */
const lineSaves = new Map<string, { said: Record<string, unknown>; typed: object[]; last?: Promise<unknown> }>();
/** A room, or a part of one, as the server says it now, with what was typed here on top. Everything it says of a room's settings goes through here on its way into the list. */
export function _keepTyped<T extends object>(channelId: string, now: T): T {
	const open = lineSaves.size ? lineSaves.get(voicePolicyKey(channelId)) : undefined;
	if (!open) return now;
	for (const name of Object.keys(open.said)) if (name in now) open.said[name] = now[name as keyof T];
	return Object.assign({ ...now }, ...open.typed);
}

/** How long the server may take to say what became of new settings. */
export const settingsAnswer = { within: 30_000 };
/** The server's answer names these when they were sent. Of the rest it takes some without a word, and some not at all. */
const NAMED = ['name', 'description', 'forceSpoiler', 'autoDeleteAfter'];
/** What the server took, or why it refuses. Null: no answer came, so it may have taken it or not. */
type Verdict = { took: object } | { why: string } | null;
/** Gives the server new settings over the live connection. `then` runs right when the answer comes, before the next word on the line. */
function saveOverLine<T>(sock: Socket, channelId: string, settings: Record<string, unknown>, then: (verdict: Verdict) => T): Promise<T> {
	return new Promise((resolve) => {
		const stops: (() => void)[] = [];
		const end = (verdict: Verdict) => {
			for (const stop of stops.splice(0)) stop();
			resolve(then(verdict));
		};
		const hear = (event: string, heard: (payload?: Record<string, unknown>) => void) => {
			sock.on(event, heard);
			stops.push(() => sock.off(event, heard));
		};
		// A save that was given up can still be answered. That is no answer to this one.
		hear('channel-settings-updated', (payload) => {
			if (payload?.channelId === channelId && NAMED.every((name) => (payload[name] ?? null) === (settings[name] ?? null))) end({ took: payload });
		});
		// Not every refusal names its room. Whose it is, is only clear while no other room waits.
		hear('channel-settings-error', (payload) => {
			if (payload?.channelId ? payload.channelId === channelId : lineSaves.size === 1) end({ why: String(payload?.error ?? '') });
		});
		const timer = setTimeout(() => end(null), settingsAnswer.within);
		stops.push(() => clearTimeout(timer), connected.subscribe((stands) => { if (!stands) end(null); }));
		try { sock.emit('update-channel-settings', { channelId, settings }); } catch { end(null); }
	});
}

/**
 * Saves over the live line what was typed for a room, or the `numbers` of a live one as they are when its turn comes.
 * `lost`: it never left, or the server took nothing of it. `some`: it took a part. Null: there was nothing to save.
 */
async function saveTyped(channelId: string, typed: Partial<Channel>, numbers: () => object = () => ({})): Promise<'saved' | 'some' | 'lost' | 'not saved' | 'unknown' | null> {
	const room = voicePolicyKey(channelId);
	const isCurrent = () => room === voicePolicyKey(channelId);
	const line = () => (isCurrent() && get(connected) ? getSocket() : null);
	const settings = () => ({ ...typed, ...numbers() });
	if (!Object.keys(settings()).length) return null;
	if (!line()) return 'lost';
	const open = lineSaves.get(room) ?? { said: {}, typed: [] };
	lineSaves.set(room, open);
	const before = getChannelById(channelId);
	open.said = { ...Object.fromEntries(Object.keys(typed).map((name) => [name, before?.[name as keyof Channel]])), ...open.said };
	open.typed.push(typed);
	const show = () => {
		if (isCurrent()) channels.update((list) => list.map((ch) => (ch.id === channelId ? Object.assign({ ...ch }, open.said, ...open.typed) : ch)));
	};
	/** This one is through, and the server has `took` of it. */
	const settle = (took: object) => {
		Object.assign(open.said, took);
		open.typed.shift();
		if (!open.typed.length) lineSaves.delete(room);
		show();
	};
	show();
	const earlier = open.last;
	const done = (async () => {
		await earlier;
		const sock = line();
		const changes = settings();
		if (!sock || !Object.keys(changes).length) { settle({}); return sock ? null : 'lost'; }
		return saveOverLine(sock, channelId, changes, (verdict) => {
			const took = Object.entries(typed).filter(([name]) => verdict && 'took' in verdict && name in verdict.took);
			settle(Object.fromEntries(took));
			if (!verdict) return 'unknown';
			if ('why' in verdict) {
				if (isCurrent()) showToast(verdict.why || get(_)('messages.time_not_saved'), 'error');
				return 'not saved';
			}
			if (took.length === Object.keys(typed).length) return 'saved';
			return took.length || Object.keys(changes).length > Object.keys(typed).length ? 'some' : 'lost';
		});
	})();
	open.last = done.catch(() => {});
	return done;
}

/** Saves what is given here; the server keeps the rest. False when something of it was not saved, and then the person has been told. */
export async function updateChannelSettings(channelId: string, settings: {
	name?: string;
	description?: string;
	isPrivate?: boolean;
	voiceSettings?: any;
	minRole?: string;
	autoDeleteAfter?: string | number | null;
	persistMessages?: boolean;
	forceSpoiler?: boolean;
	/** A live room: how long a message stays, and how many. */
	liveTtlMs?: number;
	liveCap?: number;
}): Promise<boolean> {
	if (Object.keys(settings).length === 0) return true;
	const say = (words: 'time_not_saved' | 'rest_not_saved' | 'some_not_saved') => showToast(get(_)(`messages.${words}`), 'error');
	if (!getSocket()) { say('time_not_saved'); return false; }
	const context = voicePolicyKey(channelId);
	/** The same person on the same server. The line may break and come back while the first parts are on their way. */
	const isCurrent = () => context === voicePolicyKey(channelId);
	const { autoDeleteAfter, liveTtlMs, liveCap, voiceSettings, ...others } = settings;
	const rest = Object.fromEntries(Object.entries(others).filter(([, value]) => value !== undefined)) as Partial<Channel>;

	// Each part goes by itself. One that is not saved says so, and takes nothing else along. All of them leave now: one
	// that waited here for another would go after what is saved later, and win over it.
	const words = saveTyped(channelId, rest);
	const rules = voiceSettings === undefined ? null : saveRules(channelId, voiceSettings);
	const time = autoDeleteAfter === undefined ? null : await pickLifetime(channelId, autoDeleteAfter);
	// The time is saved by then. A live room's two numbers only count when it is said once more with them, and that would undo a newer one.
	const numbers = await saveTyped(channelId, {}, () => (liveTtlMs !== undefined || liveCap !== undefined) && time === 'saved' && !lifetimePicks.has(context) && isLiveRoom(getChannelById(channelId))
		? { autoDeleteAfter, ...(liveTtlMs !== undefined ? { liveTtlMs } : {}), ...(liveCap !== undefined ? { liveCap } : {}) } : {});
	const parts = [time, await rules, await words, numbers];
	if (!isCurrent()) return false;
	const silent = parts.slice(1).includes('unknown');
	if (silent || parts.includes('lost') || parts.includes('some')) {
		// With nothing saved at all the earlier settings hold, and a time that was not saved has said so.
		const nothing = parts.every((part) => part === null || part === 'not saved' || part === 'skipped' || part === 'lost');
		if (!nothing) say(silent ? 'rest_not_saved' : 'some_not_saved');
		else if (time !== 'not saved') say('time_not_saved');
	}
	return parts.every((part) => part === null || part === 'saved' || part === 'skipped');
}

export function _updatePinnedChannels(): void { updatePinnedChannels(); }
export function _getChannelById(channelId: string | null | undefined): Channel | undefined { return getChannelById(channelId); }
