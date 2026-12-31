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
import { API_TIMEOUT_MS, RequestTimeoutError } from './apiRequest';
import { RoomNotReachedError } from './channelMembership';
import { getAuthToken, getStoredDbUserId, getStoredUsername, authSessionGeneration, onAuthSessionCleared } from './authSession';
import { getServerUrl } from './serverUrl';
import { accountPreferenceKey } from './openingSurfacePreference';
import { showToast } from './toast';
import { sharedReorderBatch } from './channelReorder';
import { markNotOpened } from './roomsNotOpened';
import { captureGroupAccess, groupMembership } from './groupAccess';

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

/** The pauses before a room is asked for again when no answer came. The first request gets 15 seconds, the others 30: in all about two minutes. */
const JOIN_AGAIN_MS = [2_000, 4_000, 8_000];
/** The newest wish to open each room: an older one that is still waiting stops. */
const joinWishes = new Map<string, number>();
let joinWish = 0;
/** Nobody refused anything. */
const lineFailed = (error: unknown) => error instanceof RequestTimeoutError || error instanceof RoomNotReachedError || error instanceof TypeError;

export function joinChannel(channelId: string): void {
	const sock = getSocket();
	if (!sock || !channelId) return;
	const socketId = sock.id;
	let hasAccess: () => boolean;
	try { hasAccess = captureGroupAccess(channelId); }
	catch { showToast('You no longer have access to this group', 'error'); return; }
	markNotOpened(channelId, false);
	const wish = ++joinWish;
	joinWishes.set(channelId, wish);
	const listed = () => get(channels).some((channel) => channel.id === channelId);
	const wasListed = listed();
	// A room that was deleted or closed meanwhile is nobody's wish any more.
	const wanted = () => joinWishes.get(channelId) === wish && getSocket() === sock && (!socketId || sock.id === socketId) && (!wasListed || listed());
	const ask = (tries: number): void => {
		void ensureChannelMembership(channelId, tries ? 2 * API_TIMEOUT_MS : API_TIMEOUT_MS).then(() => {
			if (!hasAccess() || !wanted()) return;
			markNotOpened(channelId, false);
			sock.emit('join-channel', channelId);
		}).catch((error: unknown) => {
			if (!wanted()) return;
			// The live connection is there and only this request was lost: without asking again the room
			// would stay without its messages until the next reconnect.
			if (lineFailed(error) && tries < JOIN_AGAIN_MS.length) {
				setTimeout(() => { if (wanted() && hasAccess()) ask(tries + 1); }, JOIN_AGAIN_MS[tries]);
				return;
			}
			markNotOpened(channelId);
			showToast(error instanceof Error ? error.message : 'Could not open channel', 'error');
		});
	};
	ask(0);
}

export function switchChannel(channelId: string): void {
	if (!channelId) return;
	if (!groupMembership.acceptsContent(channelId)) return;
	persistLastChannel(channelId);
	const currentChannelId = get(currentChannel);
	if (currentChannelId !== channelId) {
		const previousChannel = get(channels).find((channel) => channel.id === currentChannelId);
		currentChannel.set(channelId);
		if ((previousChannel?.autoDeleteAfter as string | null | undefined) === 'live') {
			// What is known of the room goes with its rows, or it would be called empty until it is open again.
			void import('./messagePagination').then(({ _forgetHistory }) => _forgetHistory(currentChannelId));
			}
		}
	joinChannel(channelId);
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

export async function deleteChannel(channelId: string, options: { preserveChildren?: boolean } = {}): Promise<DeletedRoom> {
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

async function persistRetentionChoice(channelId: string, value: string | number | null): Promise<void> {
	const token = getAuthToken();
	if (!token) throw new Error('Sign in again before changing retention.');
	const response = await fetch(`${getServerUrl()}/api/channels/${encodeURIComponent(channelId)}/retention`, {
		method: 'PUT',
		credentials: 'include',
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ retention: retentionWireValue(value) })
	});
	const data = await response.json().catch(() => ({}));
	if (!response.ok) throw new Error(data.error || `Retention could not be saved (${response.status}).`);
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
}): Promise<void> {
	const sock = getSocket();
	if (!sock) return;
	const context = voicePolicyKey(channelId);
	const isCurrent = () => getSocket() === sock && context === voicePolicyKey(channelId);

	if (settings.autoDeleteAfter !== undefined) {
		try {
			await persistRetentionChoice(channelId, settings.autoDeleteAfter);
		} catch (error) {
			showToast(error instanceof Error ? error.message : 'Retention could not be saved.', 'error');
			return;
		}
	}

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
		...(settings.autoDeleteAfter !== undefined ? { autoDeleteAfter: settings.autoDeleteAfter as any } : {}),
		...(settings.persistMessages !== undefined ? { persistMessages: settings.persistMessages } : {}),
		...(settings.watchQueueEnabled !== undefined ? { watchQueueEnabled: settings.watchQueueEnabled } : {}),
		...(settings.forceSpoiler !== undefined ? { forceSpoiler: settings.forceSpoiler } : {}),
		...(settings.voiceSettings !== undefined ? { voiceSettings: settings.voiceSettings } : {})
	} : ch));
	sock.emit('update-channel-settings', { channelId, settings });
}

export function _updatePinnedChannels(): void { updatePinnedChannels(); }
export function _getChannelById(channelId: string | null | undefined): Channel | undefined { return getChannelById(channelId); }
