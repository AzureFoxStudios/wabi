/**
 * Socket.ts - Backwards-compatible wrapper
 *
 * This module re-exports everything from socket-manager.ts to maintain
 * compatibility with existing imports throughout the codebase.
 *
 * The actual implementation is in socket-manager.ts which provides:
 * - Cross-browser WebSocket stability (Chrome + Firefox parity)
 * - State machine for connection lifecycle
 * - No duplicate connections or listeners
 * - Clean reconnection with exponential backoff
 * - Proper teardown on navigation
 *
 * Migration: All new code should import from '$lib/socket-manager' directly.
 * This file exists for backwards compatibility only.
 */

import { writable, get } from 'svelte/store';
import type { Channel, Emoji, User } from './socket-types';
import { getSocket, connected } from './socketConnection';
import { getWabiDB } from '$lib/wabidb';
import { loadOlderHistory } from './messagePagination';
import { awaitDmCreation, awaitDmDeletion, normalizeCreateDmTargetId, type DeleteDmResult } from './dmEntry';

// Re-export everything from the new socket manager

// Stubs for symbols no longer exported by socket-manager but still imported downstream
export class socketManager {
	static getInstance() { return this; }
}
export const dmPanelSignal = writable<{ channelId: string; otherUser: User } | null>(null);
export { emojis } from './emoji-store';

/** The sign-in page needs this file as well. What carries a call is a tenth of that page's weight, so it comes with the app. */
const calls = () => import('./calling_impl_core');

export async function joinVoiceChannel(channelId: string) {
	const { joinVoiceChannel: join } = await calls();
	const sock = getSocket();
	if (!sock) throw new Error('Socket is not connected');
	return join(sock, channelId);
}

/** Also while the app makes a new connection and has none just now: then it does not go back into the room with it. */
export async function leaveVoiceChannel(channelId?: string) {
	const { leaveVoiceChannel: leave } = await calls();
	if (channelId) await leave(getSocket(), channelId);
}

export function retryDecryptLoadedDmMessages() { console.warn('[stub] retryDecryptLoadedDmMessages'); }
export function loadOlderMessages(channelId: string) { return loadOlderHistory(channelId); }

export async function updateProfile(...args: any[]) {
	const sock = getSocket();
	if (!sock) return;
	const callback = typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
	const [first, profilePicture, bio, username] = args;
	const patch =
		first && typeof first === 'object'
			? first
			: {
					...(typeof first === 'string' ? { status: first } : {}),
					...(typeof profilePicture === 'string' ? { profilePicture } : {}),
					...(typeof bio === 'string' ? { bio } : {}),
					...(typeof username === 'string' ? { username } : {})
				};
	const db = getWabiDB();
	const online = get(connected);
	if (db && !online) {
		await db.enqueue({ scopeId: 'corechat', type: 'update-profile', payload: patch });
		return;
	}
	sock.emit('update-profile', patch, callback);
}

export type CreateDMResult =
	| { ok: true; channelId: string; channel?: Channel }
	| { ok: false; error: string; channelId?: string };

export function createDM(userId: string): Promise<CreateDMResult> {
	const sock = getSocket();
	const targetUserId = normalizeCreateDmTargetId(userId);
	if (!sock) return Promise.resolve({ ok: false, error: 'Not connected' });
	if (!targetUserId) return Promise.resolve({ ok: false, error: 'No user selected' });
	return awaitDmCreation(sock, targetUserId);
}

/** Resolves with the server's answer for this DM, so a refusal can be shown. Throws when it could neither be sent nor kept for later. */
export async function deleteDM(channelId: string): Promise<DeleteDmResult> {
	const sock = getSocket();
	// Between two attempts to connect there is no socket at all.
	if (!sock || !get(connected)) {
		const db = getWabiDB();
		if (!db) throw new Error('Not connected');
		await db.enqueue({ scopeId: 'corechat', type: 'delete-dm', payload: { channelId } });
		return { ok: true, queued: true };
	}
	return awaitDmDeletion(sock, channelId);
}

export function getDMChannelIdForUser(current: User, target: User): string {
	const a = current.dbUserId;
	const b = target.dbUserId;
	if (a == null || b == null) return '';
	const ids = [a, b].sort();
	return `dm-user-${ids[0]}-user-${ids[1]}`;
}
export function uploadEmote(_file: File) { console.warn('[stub] uploadEmote'); }
export function deleteEmote(name: string) {
	const sock = getSocket();
	if (!sock) return;
	sock.emit('delete-emoji', name);
}
export function uploadEmoji(_file: File) { console.warn('[stub] uploadEmoji'); }
export function deleteEmoji(name: string) {
	const sock = getSocket();
	if (!sock) return;
	sock.emit('delete-emoji', name);
}

export {
	// Singleton manager
// socketManager,

	// Connection
	getSocket,
	initSocket,
	disconnect,

	// Stores
	socket,
	channels,
	pinnedChannels,
	currentChannel,
	channelMessages,
	channelMessagesStore,
	dropChannelMessagesStore,
	users,
	serverMembers,
	typingUsers,
	currentUser,
	connected,
	unreadCount,
	lastReadMessageId,
	channelUnreadCounts,
// dmPanelSignal,
	activeVoiceChannel,
	voiceChannelMembers,
	roleDefinitions,
// emojis,
	connectionState,

	// Pagination stores (client-side)
	channelLoadedArchives,
	channelAvailableArchives,
	channelLoadingOlder,

	// Server-side history pagination stores
	channelHistoryLoading,
	channelHasMoreHistory,
	channelOldestMessageId,

	// Channel operations
	joinChannel,
	switchChannel,
// joinVoiceChannel,
// leaveVoiceChannel,
	subscribeVoiceChannel,
	unsubscribeVoiceChannel,
	setVoiceTransmitMode,
	createChannel,
	createBreakoutRooms,
	closeBreakoutRooms,
	moveUserToBreakout,
	moveUserToVoiceChannel,
	kickVoiceMember,
	createThread,
	deleteChannel,
	deleteChannel as deleteChannelWithOptions,
	pinChannel,
	unpinChannel,
	updateChannelSettings,
	reorderChannels,

	// Message operations
	sendMessage,
// retryDecryptLoadedDmMessages,
	editMessage,
	deleteMessage,
	togglePinMessage,
// loadOlderMessages,

	// Server-side history loading
	loadHistory,
	loadOlderHistory,
	channelHasNewerHistory,
	channelHistoryFailed,
	channelMissedMessages,
	loadNewerHistory,
	loadLatestHistory,
	retryHistory,
	showMessage,

	// User operations
	sendTyping,
// updateProfile,
	markMessagesAsRead,
	markChannelAsRead,

	// DM/Group operations
// undefined,
// deleteDM,
// "",
	createGroup,
	leaveGroup,
	kickGroupMember,
	addGroupMember,
	updateGroupAvatar,

	// Role operations
	assignRole,
	removeUserRole,
	assignBadge,
	removeBadge,
	badgeCatalog,
	banUser,

	// Emote operations
// uploadEmote,
// deleteEmote,

	// Emoji operations
// uploadEmoji,
// deleteEmoji,

	// Reaction operations
	addReaction,
	removeReaction,

	// Types
	type ConnectionState
} from './socket-manager';

// Stub store still consumed by SyncLoadingOverlay.svelte
export const syncProgress = writable<{ current: string; loaded: number; total: number } | null>(null);

// Re-export types from socket-types
export type { FileAttachment, Message, Emoji, User, UserBadge, Channel, MessageEntity, VoiceChannelSettings } from './socket-types';

// Re-export user lookup store
export { userLookup, getUserByUsername, getUserByIdentityId, getUserByMessageAuthor, getUserByMentionValue, getDMOtherUser, resolvePayTargetUser, getCurrentReactionIdentityIds, getReactionTooltip, isOwnMessage } from './userLookupStore';
