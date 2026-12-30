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
import { createChannelApi, deleteChannelApi } from './api';
import type { NewRoomAccess } from './api/types';
import { ensureChannelMembership } from './api/channelAccess';
import { getAuthToken, getStoredDbUserId, getStoredUsername, authSessionGeneration, onAuthSessionCleared } from './authSession';
import { getServerUrl } from './serverUrl';
import { accountPreferenceKey } from './openingSurfacePreference';
import { showToast } from './toast';
import { _ } from './i18n';
import { sharedReorderBatch } from './channelReorder';
import { captureGroupAccess, groupMembership } from './groupAccess';
import { holdsChat, isLiveRoom } from './channelTypes';
import { insideRoom } from './historyRuns';
import { parseRetentionTimeline } from './messageRetentionTimeline';
import { roomRetention } from './retentionDisplay';
import { noAnswer } from './signingIn';

export const channels = writable<Channel[]>([]);
export const pinnedChannels = writable<Channel[]>([]);
/** Stands in for the open room until the server's list arrives; a real room has it as its id only on old servers. */
export const NO_ROOM_YET = 'general';
export const currentChannel = writable<string>(NO_ROOM_YET);

function lastChannelStorageKey(): string {
	return accountPreferenceKey('last-channel', getServerUrl(), getStoredDbUserId() || getStoredUsername() || 'guest');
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
	return JSON.stringify([getServerUrl(), getStoredDbUserId() || getStoredUsername(), authSessionGeneration(), channelId]);
}

export async function fetchVoicePolicy(channelId: string): Promise<void> {
	const serverUrl = getServerUrl();
	const token = getAuthToken();
	if (!token) return;
	const key = voicePolicyKey(channelId);
	if (hydratedVoicePolicies.has(key) || refusedVoicePolicies.has(channelId)) return;
	hydratedVoicePolicies.add(key);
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
		if (payload.voiceSettings) {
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

/**
 * Ask the server for a room: what was said there last, and what is said from now on. False when it did not let this
 * person in; they have been told why. After a lost connection the rooms in view are asked for again by themselves.
 * At the door of a live room nothing is asked: its words come once somebody goes in (liveVisit.ts).
 */
export async function joinChannel(channelId: string): Promise<boolean> {
	const sock = getSocket();
	if (!sock || !channelId) return true;
	const room = getChannelById(channelId);
	if (room && holdsChat(room) && isLiveRoom(room) && !insideRoom(channelId)) return true;
	const socketId = sock.id;
	let hasAccess: () => boolean;
	try { hasAccess = captureGroupAccess(channelId); }
	catch { showToast('You no longer have access to this group', 'error'); return false; }
	try {
		await ensureChannelMembership(channelId);
		if (hasAccess() && getSocket() === sock && (!socketId || sock.id === socketId)) sock.emit('join-channel', channelId);
		return true;
	} catch (error) {
		if (getSocket() !== sock || sock.id !== socketId) return true;
		// The line went down on the way: the room says so itself, and is asked for again when it is back.
		if (noAnswer(error) && sock.connected === false) return true;
		showToast(noAnswer(error) ? get(_)('messages.room_no_answer') : error instanceof Error ? error.message : 'Could not open channel', 'error');
		return false;
	}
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

export async function deleteChannel(channelId: string, options: { preserveChildren?: boolean } = {}): Promise<void> {
	try {
		await deleteChannelApi(channelId, options);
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
	} catch (e) {
		console.error('[channelStore] Failed to delete channel:', e);
		throw e;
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
		signal: AbortSignal.timeout(30_000)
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
 * Asks the server for another time and then shows what holds. False when that is not the new one; the
 * person has been told. The live connection speaks in order, so what it said meanwhile is newer than an
 * answer that comes now.
 */
async function changeLifetime(channelId: string, value: string | number | null): Promise<boolean> {
	const context = voicePolicyKey(channelId);
	const before = getChannelById(channelId)?.autoDeleteAfter;
	let answer = await persistRetentionChoice(channelId, value);
	if (answer !== 'not saved') {
		let held = answer === 'saved' ? value : await readRetentionChoice(channelId);
		if (context !== voicePolicyKey(channelId)) return false;
		const told = getChannelById(channelId)?.autoDeleteAfter;
		if (told !== before) held = told;
		// With no answer at all the room shows no time until the server says one.
		channels.update((list) => list.map((ch) => ch.id === channelId ? { ...ch, autoDeleteAfter: held as Channel['autoDeleteAfter'] } : ch));
		if (answer === 'unknown' && held !== undefined) answer = roomRetention({ autoDeleteAfter: held }) === roomRetention({ autoDeleteAfter: value }) ? 'saved' : 'not saved';
	}
	if (answer !== 'saved') showToast(get(_)(answer === 'unknown' ? 'dmconv.lifetime_unknown' : 'file_offers.save_error'), 'error');
	return answer === 'saved';
}

/** The newest pick of a time for each room. They go to the server one after the other, or an earlier one could win over a later one. */
const lifetimePicks = new Map<string, { done: Promise<boolean> }>();
function pickLifetime(channelId: string, value: string | number | null): Promise<boolean> {
	const room = voicePolicyKey(channelId);
	const earlier = lifetimePicks.get(room)?.done;
	const mine = {} as { done: Promise<boolean> };
	lifetimePicks.set(room, mine);
	return (mine.done = (async () => {
		await earlier;
		// Another one was picked while this one waited: nobody needs it any more.
		if (lifetimePicks.get(room) !== mine) return true;
		try { return await changeLifetime(channelId, value); }
		finally { if (lifetimePicks.get(room) === mine) lifetimePicks.delete(room); }
	})());
}

async function persistVoicePolicy(channelId: string, value: NonNullable<Channel['voiceSettings']>): Promise<Channel['voiceSettings']> {
	const token = getAuthToken();
	if (!token) throw new Error('Sign in again before changing voice settings.');
	const response = await fetch(`${getServerUrl()}/api/voice-policy/${encodeURIComponent(channelId)}`, {
		method: 'PUT',
		credentials: 'include',
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ voiceSettings: value })
	});
	const data = await response.json().catch(() => ({}));
	if (!response.ok) throw new Error(data.error || `Voice settings could not be saved (${response.status}).`);
	return data.voiceSettings as Channel['voiceSettings'];
}

export async function updateChannelSettings(channelId: string, settings: {
	name?: string;
	description?: string;
	isPrivate?: boolean;
	voiceSettings?: any;
	minRole?: string;
	autoDeleteAfter?: string | number | null;
	persistMessages?: boolean;
	watchQueueEnabled?: boolean;
	forceSpoiler?: boolean;
	/** A live room: how long a message stays, and how many. */
	liveTtlMs?: number;
	liveCap?: number;
}): Promise<void> {
	const sock = getSocket();
	if (!sock) return;
	const context = voicePolicyKey(channelId);
	const isCurrent = () => getSocket() === sock && context === voicePolicyKey(channelId);

	if (settings.autoDeleteAfter !== undefined && !(await pickLifetime(channelId, settings.autoDeleteAfter))) return;

	if (!isCurrent()) return;
	if (settings.voiceSettings !== undefined) {
		try {
			settings.voiceSettings = await persistVoicePolicy(channelId, settings.voiceSettings);
			if (!isCurrent()) return;
			hydratedVoicePolicies.add(context);
		} catch (error) {
			showToast(error instanceof Error ? error.message : 'Voice settings could not be saved.', 'error');
			return;
		}
	}

	if (!isCurrent()) return;
	channels.update((list) => list.map((ch) => ch.id === channelId ? {
		...ch,
		...(settings.name !== undefined ? { name: settings.name } : {}),
		...(settings.description !== undefined ? { description: settings.description } : {}),
		...(settings.persistMessages !== undefined ? { persistMessages: settings.persistMessages } : {}),
		...(settings.watchQueueEnabled !== undefined ? { watchQueueEnabled: settings.watchQueueEnabled } : {}),
		...(settings.forceSpoiler !== undefined ? { forceSpoiler: settings.forceSpoiler } : {}),
		...(settings.voiceSettings !== undefined ? { voiceSettings: settings.voiceSettings } : {})
	} : ch));
	// The time is saved already, and said twice it could undo a newer one. A live room's two numbers only count together with it.
	const { autoDeleteAfter: _saved, ...others } = settings;
	const rest = settings.liveTtlMs === undefined && settings.liveCap === undefined ? others : settings;
	if (Object.keys(rest).length > 0) sock.emit('update-channel-settings', { channelId, settings: rest });
}

export function _updatePinnedChannels(): void { updatePinnedChannels(); }
export function _getChannelById(channelId: string | null | undefined): Channel | undefined { return getChannelById(channelId); }
