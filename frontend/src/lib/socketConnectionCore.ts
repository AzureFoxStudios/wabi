/**
 * socketConnectionCore.ts
 * SocketManager class: Socket connection lifecycle and state management
 */

import { aiListChanged } from './aiListNews';
import { awayForUpdate, setDowntime } from './downtime';
import { guestPlace, placeIsKept, readGuestPlace } from './guestPlace';
import { endMember, hideMembers, mergeVisibleMembers, nameMembers, onlineSubset } from './guestMemberVisibility';
import { roomOverKnown, roomsAfterAnswer } from './channelListAnswer';
import { isLiveRoom, landingRoom } from './channelTypes';
import { selfInRoster } from './selfInRoster';
import { getStoredDbUserId } from './authSession';
import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import { browser } from '$app/environment';
import { tick } from 'svelte';
import { get } from 'svelte/store';
import { authStore } from './authStore';
import { getServerUrl, normalizeServerUrl, resolveServerUrl, stillInUse } from './serverUrl';
import { getAuthToken, getGuestSessionId, authSessionGeneration, isTemporaryGuestSession, onAuthSessionCleared, setGuestLeavesForGood } from './authSession';
import { authRejectionOutcome } from './authRejection';
import { getRefreshToken, placeWasKept, tryRefresh } from './api/authRefresh';
import { VALID_TRANSITIONS, type ConnectionState, socket, connected, connectionState } from './socketConnectionState';
import { callSessionManager, backfillCallSessionChannelNames } from './callSessionManager';
import { callSocketDisconnected, callSocketInitialized, callsLoaded } from './callSocketLifecycle';
import { SocketHeartbeat } from './socketConnectionHeartbeat';
import { SocketReconnectionManager } from './socketConnectionReconnect';
import { drainOutboundQueue } from '$lib/wabidb/drain';
import { getWabiDB } from '$lib/wabidb';
import { groupMembership, captureGroupAccess } from './groupAccess';
import { membershipRevision } from './groupMembership';
import { cancelGroupOperations, groupsAreKnown } from './groupOperations';
import { removeConversationView, updateGroupPanels } from './groupClientState';
import { applyRemoteRecordingPresence, keepRecorders, whenSignIsHere } from './callRecordingPresence';
import { applyServerRoleUpdate, parseServerRoleUpdate } from './serverRoleUpdates';
import { isCurrentUserProfile } from './profileIdentity';
import { editRefusalText, limitRefusalText, sendRefusalText } from './limitRefusal';
import { messageDeliveries, noteKnowsRepeats, parseMessageAcceptance, parseMessageFailure, isOwnMessage, isSameMessageIdentity } from './messageDelivery';
import type { Channel, Message, User } from './socket-types';
import { forgetReadable } from './e2ee';
import { isE2eeEnvelopeText, keepE2eeRead } from './e2eeEnvelope';
import { byItsTime, isLocalRow, placePage, unsentLast } from './historyWindow';
import { _askAboutUnanswered, _messageArrived, _messageRefused, _roomArrived, _roomNotGiven, _wentAgain } from './unsentMessages';
import { _chatAnswered } from './dm/deletedLater';
import { _editRefused, _messageEdited, _messageOfEdit, _messageWithEditGone, _roomOfEdits } from './messageEdits';
import { inRuns, insideRoom, isRun, rowsAt, runsOf, sendAway, withoutRooms } from './historyRuns';
import { channels, currentChannel, joinChannel, roomsOnScreen, descendantIds, _didNotOpen, _isDeleting, _keepTyped, _saidLive, _updatePinnedChannels, readLastChannel, moveOnTo, settlePendingReorder, rejectPendingReorder, _resetPendingReorders } from './channelStore';
import { accessPolicyUpdateRefreshesRooms, type ChannelAccessPolicyUpdate } from './channelAccessEvents';
import { channelAccessPolicyVersion } from './channelAccessPolicyVersion';
import { refreshRoleHolders } from './serverRoles';
import { upsertBreakoutRooms, removeBreakoutRooms } from './breakoutChannels';
import { SURFACED_SOCKET_ERRORS } from './surfacedSocketErrors';
import { roomLeftByModerator, VOICE_REMOVED_EVENT } from './voiceRemovedNotice';
import { channelMessages, channelUnreadCounts, openEnvelopes, _accepted, _letGoOfLiveRoom, _incrementUnreadCount, _forgetUnread, _updateOptimisticMessage, _removeOptimisticMessage, _deleteAnswered, _deleteRefused, settlePendingDelete, forgetFilesOfMessage } from './messageStore';
import { forgetMediaCopies } from './fileLinks/mediaCopies';
import {
	loadDmPreview, _awaitsHistory, _completeHistoryRequest, _applyHistoryPage, _refuseHistoryRequest, _restartHistoryRequests, _forgetHistory, _noteArrival, _dropOwnBelowGap,
	_acceptsSnapshot, _snapshotApplied, _acceptsNewMessage, _noteHistoryChange, _historyCleared, boundHistory
} from './messagePagination';
import { _forgetPins, _notePin, _pinsLoaded, _setPins, loadPins } from './channelPins';
import { isRenderableMessage } from '$lib/displayEnhancements';
import { mergeServerEmotes, removeServerEmote, clearServerEmotes, type ServerEmote } from './emoji-store';
import { recordSuccessfulServerConnection } from './savedServerActions';
import {
	centerDmChannelId,
	centerDmOtherUser,
	centerGroupChannel,
	dmOtherUser,
	selectedDmChannelId,
	selectedGroupChannel
} from './layoutStoreStates';
import { forgetAccountPlaces } from './accountPlaces';

/** Rooms that are on screen here, or of which something is held. A live room nobody is in only counts as unread. */
const roomsHere = (): Set<string> => new Set([...roomsOnScreen(), ...Object.keys(get(channelMessages)).filter((key) => !isRun(key)), ...Object.keys(get(channelUnreadCounts))]);

/** A room this person has no part in any more: nobody stays inside of it, what was said there goes from this device, and it does not count as unread. */
function letGoOf(channelId: string): void {
	sendAway(channelId);
	_forgetHistory(channelId);
	_forgetPins(channelId);
	_forgetUnread(channelId);
}

const isRoom = (room: Channel | undefined): room is Channel => Boolean(room) && !['dm', 'group', 'category'].includes(room!.type ?? '');

/** The open room is gone. `next` takes its place; empty, or a private chat, when no room is left. The shell says it; this module raises no toasts. */
function sayRoomGone(room: Channel | undefined, next: string, deleted = false): void {
	if (!isRoom(room) || typeof window === 'undefined') return;
	const another = isRoom(get(channels).find(({ id }) => id === next));
	window.dispatchEvent(new CustomEvent('wabi-room-closed', { detail: { name: room.name, deleted, another } }));
}

/** Stable identity for message list rows. Prefer server id once accepted. */
function messageRowKey(message: Message, index = 0): string {
	const id = String(message?.id ?? '').trim();
	if (id && !id.startsWith('optimistic:')) return id;
	const cmid = String(message?.clientMessageId ?? message?.clientNonce ?? '').trim();
	if (cmid) return cmid;
	if (id) return id;
	return `__missing_${index}`;
}

function isSameMessageRow(candidate: Message, incoming: Message): boolean {
	return isSameMessageIdentity(candidate, incoming);
}

function scopedMessageCorrelation(message: Message): Message {
	if (!message || isOwnMessage(message, get(currentUser))) return message;
	return { ...message, clientMessageId: undefined, clientNonce: undefined };
}

function mergeMessageRow(candidate: Message, received: Message): Message {
	// The server sends the envelope every time; a message already read keeps its text.
	const incoming = keepE2eeRead(candidate, received);
	return {
		...candidate,
		...incoming,
		clientMessageId: incoming.clientMessageId || candidate.clientMessageId,
		id: incoming.id || candidate.id,
		deliveryState: undefined,
		deliveryError: undefined,
		deliveryOutcome: undefined
	};
}

function dedupeMessagesKeepOrder(items: Message[]): Message[] {
	const byKey = new Map<string, Message>();
	items.forEach((m, i) => {
		if (!isRenderableMessage(m)) return;
		byKey.set(messageRowKey(m, i), m);
	});
	const seen = new Set<string>();
	const out: Message[] = [];
	items.forEach((m, i) => {
		if (!isRenderableMessage(m)) return;
		const key = messageRowKey(m, i);
		if (seen.has(key)) return;
		seen.add(key);
		out.push(byKey.get(key) || m);
	});
	return out;
}

export function mergeHistoryMessages(existing: Message[], incoming: Message[], older = false): Message[] {
	const held = [...existing], shared = new Set<number>();
	const page = incoming.map((message) => {
		const index = held.findIndex((candidate) => isSameMessageRow(candidate, message));
		if (index < 0) return message;
		shared.add(index);
		return (held[index] = mergeMessageRow(held[index], message));
	});
	return unsentLast(dedupeMessagesKeepOrder(placePage(held, shared, page, older)));
}

/** Collapse list items that would crash Svelte keyed {#each} blocks. */
function dedupeByIdKey<T extends { id?: string | null }>(items: T[]): T[] {
	const seen = new Set<string>();
	const out: T[] = [];
	for (const item of items) {
		const key = String(item?.id ?? '').trim();
		if (!key) continue;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(item);
	}
	return out;
}


import {
	users,
	serverMembers,
	currentUser,
	voiceChannelMembers,
	_setUsers,
	_setCurrentUser,
	_setServerMembers,
	_setRoleDefinitions,
	_setBadgeCatalog,
	_setUserBadges,
	_setVoiceRooms,
	_setVoiceChannelMembers,
	_updateVoiceChannelMember,
	_removeVoiceChannelMember,
	_mergeCurrentUserProfile
} from './presenceStore';
import { _setTypingUsers, _clearTypingUsers } from './typingStore';
import { _aiSeen, _aiSeenMessage, _clearAiSeen } from './aiSeenLive';
import { getStoredPresence, restorePresence } from './presenceControl';
import { incomingCall, outgoingCall, activeCallSessionId } from './callingStateStores';
import { INCOMING_RING_LIMIT_MS, wasDeclined } from './callRinging';
import { parseDirectRoutePlan, parseDirectRoutes, planWithinOffer } from './callRouteHandshake';

/**
 * L2: normalize wire channel payloads so Chat routes to LoreChannel.
 * Server may send `type`, `channel_type`, and/or `asset_storage`.
 */
function normalizeChannel(raw: Channel | Record<string, unknown> | null | undefined): Channel | null {
	if (!raw || typeof raw !== 'object') return null;
	const r = raw as Record<string, unknown>;
	const id = r.id ?? r.channel_id;
	if (typeof id !== 'string' || !id) return null;

	const wireType =
		(typeof r.type === 'string' && r.type) ||
		(typeof r.channel_type === 'string' && r.channel_type) ||
		'text';
	const assetStorage = r.asset_storage === true || r.assetStorage === true;
	const type =
		wireType === 'lore' || wireType === 'asset_storage' || assetStorage ? 'lore' : wireType;

	return {
		...(raw as Channel),
		id,
		type: type as Channel['type'],
		// Socket snapshots use forceSpoiler. The HTTP refresh uses force_spoiler.
		// Do not clear a known policy when a partial update omits this field.
		...(typeof r.forceSpoiler === 'boolean' ? { forceSpoiler: r.forceSpoiler }
			: typeof r.force_spoiler === 'boolean' ? { forceSpoiler: r.force_spoiler } : {}),
		// Folder nesting (category parent) — accept camel or snake.
		parentId:
			(typeof r.parentId === 'string' && r.parentId) ||
			(typeof r.parent_id === 'string' && r.parent_id) ||
			undefined,
		// Threads / breakouts — separate from category parentId.
		parentChannelId:
			(typeof r.parentChannelId === 'string' && r.parentChannelId) ||
			(typeof r.parent_channel_id === 'string' && r.parent_channel_id) ||
			undefined,
		position:
			typeof r.position === 'number'
				? r.position
				: typeof r.position === 'string' && r.position.trim() !== ''
					? Number(r.position)
					: (raw as Channel).position,
		// keep a stable flag for sidebar filters even if protocol omits it
		...(type === 'lore' || assetStorage ? { asset_storage: true } : {})
	} as Channel;
}

function normalizeChannelList(list: unknown): Channel[] {
	if (!Array.isArray(list)) return [];
	const out: Channel[] = [];
	for (const item of list) {
		const n = normalizeChannel(item as Channel);
		if (n) out.push(n);
	}
	return out;
}

function classifyError(errorMessage: string): { fatal: boolean; userMessage: string; errorType: string } {
	const lower = (errorMessage || '').toLowerCase();

	if (lower.includes('401') || lower.includes('unauthorized') || lower.includes('invalid token')) {
		return { fatal: true, userMessage: 'Invalid authentication', errorType: 'AUTH_FAILED' };
	}
	if (lower.includes('403') || lower.includes('forbidden')) {
		return { fatal: true, userMessage: 'Access denied', errorType: 'FORBIDDEN' };
	}
	if (lower.includes('404')) {
		return { fatal: true, userMessage: 'Server not found', errorType: 'NOT_FOUND' };
	}
	if (lower.includes('timeout')) {
		return { fatal: false, userMessage: 'Connection timeout', errorType: 'TIMEOUT' };
	}

	return { fatal: false, userMessage: 'Connection failed', errorType: 'NETWORK_ERROR' };
}

export class SocketManager {
	private socketInstance: Socket | null = null;
	private username: string = '';
	private authToken: string | null = null;
	private currentServerUrl: string | null = null;
	private lastRecordedServerUrl: string | null = null;
	private shouldSyncAfterReconnect = false;
	private lastConnected = 0;
	/** Whose messages are in memory. Room ids such as "general" repeat between servers. */
	private messagesOf: string | null = null;

	private state: ConnectionState = 'disconnected';
	private heartbeat: SocketHeartbeat;
	private reconnect: SocketReconnectionManager;
	private connectTimeoutMs = 20000;
	private boundListeners: Set<string> = new Set();
	private typingClearTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private lastConnectStartedAt = 0;
	private fastReconnectCount = 0;

	constructor() {
		this.heartbeat = new SocketHeartbeat(() => this.startOver());
		this.reconnect = new SocketReconnectionManager();
		onAuthSessionCleared((server) => {
			// Asked by whose rooms are in memory: a sign-out may have ended the connection first.
			if (this.messagesOf?.startsWith(`${server}|`)) {
				this.keepMessagesFor(null);
				forgetAccountPlaces();
			}
			if (normalizeServerUrl(this.currentServerUrl || '') !== server) return;
			this.reconnect.cancelReconnect();
			this.heartbeat.stop();
			this.destroySocket();
			this.username = '';
			this.authToken = null;
			this.currentServerUrl = null;
			this.transition('disconnected');
			this.clearAccountRoster();
		});
	}

	/** Another account or another server: nothing read before belongs to it. */
	private keepMessagesFor(owner: string | null): void {
		if (this.messagesOf !== null && this.messagesOf !== owner) {
			_forgetHistory();
			_forgetPins();
			_forgetUnread();
		}
		this.messagesOf = owner;
	}

	private clearAccountRoster(): void {
		clearServerEmotes();
		guestPlace.set(null);
		_setUsers([]);
		_setServerMembers([]);
		_setCurrentUser(null);
	}

	// ==================== STATE MACHINE ====================

	private canTransition(to: ConnectionState): boolean {
		const valid = VALID_TRANSITIONS[this.state];
		return valid.includes(to);
	}

	private transition(to: ConnectionState): boolean {
		if (to === this.state) {
			return true;
		}
		if (!this.canTransition(to)) {
			console.warn(`[SocketManager] Invalid transition: ${this.state} -> ${to}`);
			return false;
		}
		console.log(`[SocketManager] State: ${this.state} -> ${to}`);
		this.state = to;
		connectionState.set(to);
		connected.set(to === 'connected');
		return true;
	}

	// ==================== PUBLIC API ====================

	/** The connection to this window's server. One that still goes to another server is nobody's to send on. */
	getSocket(): Socket | null {
		if (this.currentServerUrl && normalizeServerUrl(resolveServerUrl().url) !== this.currentServerUrl) return null;
		return this.socketInstance;
	}

	getState(): ConnectionState {
		return this.state;
	}

	// ==================== CONFIGURATION ====================

	private isLocalServerUrl(serverUrl: string): boolean {
		try {
			const parsed = new URL(serverUrl);
			const host = parsed.hostname.toLowerCase();
			return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === 'tauri.localhost';
		} catch {
			return false;
		}
	}

	private applyConnectionProfile(serverUrl: string): void {
		if (this.isLocalServerUrl(serverUrl)) {
			this.reconnect.setConfig({ baseDelay: 250, maxDelay: 5000, jitterMs: 120 });
			this.connectTimeoutMs = 8000;
			return;
		}

		this.reconnect.setConfig({ baseDelay: 1000, maxDelay: 30000, jitterMs: 1000 });
		this.connectTimeoutMs = 20000;
	}

	private getAuthCredentials(authToken?: string): { token: string | null; sessionId: string | null } {
		const token = authToken || getAuthToken() || null;
		if (token) return { token, sessionId: null };

		const sessionId = getGuestSessionId() || null;
		return { token: null, sessionId };
	}

	// ==================== RECONNECTION ====================

	/** This line carries nothing any more, though nobody has said so. */
	private startOver(): void {
		this.heartbeat.stop();
		// Our own disconnect() counts as a wish to stay offline, so the retry is asked for here.
		this.destroySocket();
		this.scheduleReconnect();
	}

	/** Lines in a row that broke off in the middle of the change to a websocket. */
	private brokeInTheChange = 0;

	/** "Connection lost" was said for this outage. */
	private lossTold = false;

	private scheduleReconnect(): void {
		if (!this.canTransition('reconnecting')) return;
		if (!this.transition('reconnecting')) return;

		// The person is told, and it goes on once every half minute: an update, a power cut or a lost
		// signal can last longer than the quick tries, and nobody should have to load the page again.
		if (this.reconnect.hasExhaustedAttempts()) {
			console.error('[SocketManager] Max reconnect attempts reached, trying on slowly');
			this.transition('failed');
			// Not while the server is away for an update it announced: the badge says that.
			if (!awayForUpdate()) {
				if (!this.lossTold) authStore.setAuthError('Connection lost after multiple attempts', 'connection_lost');
				this.lossTold = true;
			}
			this.reconnect.setReconnectTimer(setTimeout(() => void this.retryConnection(), this.reconnect.getMaxDelay()));
			return;
		}

		this.reconnect.incrementAttempt();
		let delay = this.reconnect.calculateBackoffDelay();

		// Circuit breaker: if we keep disconnecting immediately after connecting
		// (the classic "disconnect -> connecting loop after Init received"), back
		// off hard instead of hammering the server in a tight reconnect storm.
		const sinceConnected = this.lastConnected > 0 ? Date.now() - this.lastConnected : Number.POSITIVE_INFINITY;
		if (sinceConnected < 5000) {
			this.fastReconnectCount += 1;
		} else {
			this.fastReconnectCount = 0;
		}
		if (this.fastReconnectCount >= 3) {
			delay = Math.max(delay, 15000);
		}

		console.log(`[SocketManager] Scheduling reconnect (attempt ${this.reconnect.getAttemptCount()}/${this.reconnect.getMaxAttempts()}) in ${Math.round(delay)}ms`);

		this.reconnect.setReconnectTimer(setTimeout(() => void this.retryConnection(), delay));
	}

	private waitsToRetry(): boolean {
		return this.state === 'reconnecting' || this.state === 'failed';
	}

	private async retryConnection(): Promise<void> {
		this.reconnect.setReconnectTimer(null);
		const currentUrl = normalizeServerUrl(this.currentServerUrl || getServerUrl());
		if (!currentUrl) {
			this.transition('failed');
			return;
		}
		const attempt = this.reconnect.getAttemptCount();
		const { rotated, nextUrl } = await this.reconnect.rotateToNextFailoverCandidate(this.currentServerUrl);
		if (!this.waitsToRetry() || this.reconnect.getAttemptCount() !== attempt ||
			(!rotated && normalizeServerUrl(getServerUrl()) !== currentUrl)) return;
		if (rotated && nextUrl) {
			this.currentServerUrl = nextUrl;
			this.reconnect.primeFailoverCandidates(nextUrl);
		}

		// Prefer a token refreshed while the timer waited. Guests still
		// use the previously captured session credential.
		const liveToken = getAuthToken() || undefined;
		this.authToken = liveToken || this.authToken;
		// The attempt before this one is over; the guard against a second connect()
		// at once must not swallow the retry, or nothing would ever try again.
		this.lastConnectStartedAt = 0;
		this.connect(this.username, this.authToken || undefined);
	}

	/**
	 * The network is back, the page is looked at again or something was sent: try now instead of at the
	 * next turn. Only while a turn is waited for, so a refused sign-in is not asked again.
	 */
	wake(): void {
		if (!this.waitsToRetry() || !this.reconnect.isWaiting() || Date.now() - this.lastConnectStartedAt < 2000) return;
		this.reconnect.cancelReconnect();
		void this.retryConnection();
	}

	private destroySocket(): void {
		for (const timer of this.typingClearTimers.values()) {
			clearTimeout(timer);
		}
		this.typingClearTimers.clear();
		_clearAiSeen();

		if (!this.socketInstance) return;
		messageDeliveries.unconfirm(this.socketInstance);
		callSocketDisconnected(this.socketInstance);
		cancelGroupOperations(this.socketInstance);
		groupMembership.beginConnection();
		try {
			this.socketInstance.removeAllListeners();
			this.socketInstance.disconnect();
		} catch (error) {
			console.warn('[SocketManager] Error destroying socket:', error);
		}
		this.socketInstance = null;
		this.boundListeners.clear();
		socket.set(null);
	}

	// ==================== CONNECTION ====================

	connect(username: string, authToken?: string): Socket | null {
		if (!browser) return null;
		const isReconnectAttempt = this.state === 'reconnecting' || this.reconnect.getAttemptCount() > 0;
		const nextServerUrl = normalizeServerUrl(getServerUrl()) || getServerUrl();

		if (this.state === 'connecting') {
			console.log('[SocketManager] Connection in progress, returning existing socket');
			return this.socketInstance;
		}

		if (this.state === 'connected' && this.socketInstance && this.username === username &&
			this.currentServerUrl === nextServerUrl) {
			console.log('[SocketManager] Already connected with same username');
			return this.socketInstance;
		}

		// Re-entry cooldown: a connect() invoked again within a few hundred ms of
		// starting a connection (e.g. overlapping bootstrap + login handlers, or
		// aggressive HMR remounts) must not spin up a second socket that the
		// server would then kick, triggering a disconnect/reconnect storm.
		if (this.socketInstance && this.username === username && this.currentServerUrl === nextServerUrl &&
			Date.now() - this.lastConnectStartedAt < 500) {
			console.log('[SocketManager] Ignoring duplicate connect() within cooldown window');
			return this.socketInstance;
		}
		this.lastConnectStartedAt = Date.now();

		if (!this.canTransition('connecting')) {
			console.warn(`[SocketManager] Cannot connect from state: ${this.state}`);
			this.forceReset();
		}
		if (this.currentServerUrl && (this.currentServerUrl !== nextServerUrl || this.username !== username)) {
			this.clearAccountRoster();
			setDowntime(null);
		}

		this.keepMessagesFor(`${nextServerUrl}|${username}`);

		this.transition('connecting');
		this.username = username;
		this.authToken = authToken || null;
		if (isReconnectAttempt) {
			this.shouldSyncAfterReconnect = true;
		}

		this.destroySocket();

		let serverUrl = getServerUrl();
		this.currentServerUrl = normalizeServerUrl(serverUrl) || serverUrl;
		this.reconnect.primeFailoverCandidates(serverUrl);
		this.applyConnectionProfile(serverUrl);
		if (this.currentServerUrl) {
			void this.reconnect.refreshFailoverCandidates(this.currentServerUrl);
		}

		const { token, sessionId } = this.getAuthCredentials(authToken);

		console.log('[SocketManager] Connecting to:', serverUrl, token ? '(token)' : sessionId ? '(session)' : '(new)');

		// Where the change to a websocket broke off twice in a row, this line stays with polling: slower, but
		// everything gets through. The one after it tries again.
		const upgrade = this.brokeInTheChange < 2;
		if (!upgrade) this.brokeInTheChange = 0;

		this.socketInstance = io(serverUrl, {
			// Establish HTTP polling first, then upgrade to WebSocket when available.
			// Socket.IO does not try the second transport when a WebSocket-first
			// handshake fails, so that order strands some mobile/tunnel clients.
			transports: ['polling', 'websocket'],
			upgrade,
			reconnection: false,
			timeout: this.connectTimeoutMs,
			withCredentials: true,
			auth: {
				token: token || undefined,
				sessionId: !token ? sessionId || undefined : undefined,
				presence: getStoredPresence(),
				// This page answers when it has put up the sign that a call is recorded.
				showsRecording: true
			},
			forceNew: true
		});

		this.bindEventListeners();
		socket.set(this.socketInstance);

		return this.socketInstance;
	}

	disconnect(): void {
		console.log('[SocketManager] Disconnect requested');
		this.reconnect.cancelReconnect();
		this.heartbeat.stop();
		this.destroySocket();
		this.username = '';
		this.authToken = null;
		this.reconnect.resetAttempts();
		this.currentServerUrl = null;
		this.shouldSyncAfterReconnect = false;
		this.transition('disconnected');
		this.clearAccountRoster();
		setDowntime(null);
	}

	/** The same person goes on under another sign-in: a guest who became a member. Rooms, messages and a call stay. */
	continueAs(token: string): void {
		const { username } = this;
		if (!username) return;
		this.forceReset();
		this.shouldSyncAfterReconnect = true;
		this.connect(username, token);
	}

	private forceReset(): void {
		console.warn('[SocketManager] Force resetting from state:', this.state);
		this.reconnect.cancelReconnect();
		this.heartbeat.stop();
		this.destroySocket();
		this.state = 'disconnected';
		this.reconnect.resetAttempts();
		connectionState.set('disconnected');
		connected.set(false);
	}

	// ==================== EVENT LISTENERS ====================

	private bindEventListeners(): void {
		if (!this.socketInstance) return;

		const sock = this.socketInstance;

		sock.removeAllListeners();
		this.boundListeners.clear();

		sock.on('connect', () => {
			groupMembership.beginConnection();
			console.log('[SocketManager] Connected, socket.id:', sock.id);

			// Realtime gate for the boot rail (no-op once the shell is gone).
			if (typeof window !== 'undefined') {
				window.dispatchEvent(new CustomEvent('wabi:boot-gate', { detail: { gate: 'realtime' } }));
			}

			this.transition('connected');
			this.lastConnected = Date.now();
			this.fastReconnectCount = 0;
			this.reconnect.resetAttempts();
			this.lossTold = false;
			// Drain any queued outbound actions now that we're connected.
			drainOutboundQueue();
			stillInUse();
			if (this.currentServerUrl) {
				this.reconnect.primeFailoverCandidates(this.currentServerUrl);
				void this.reconnect.refreshFailoverCandidates(this.currentServerUrl);
				if (this.currentServerUrl !== this.lastRecordedServerUrl) {
					this.lastRecordedServerUrl = this.currentServerUrl;
					recordSuccessfulServerConnection({
						url: this.currentServerUrl,
						username: this.username
					});
				}
			}
			this.heartbeat.start(sock);

			const { sessionId } = this.getAuthCredentials();
			if (sessionId && !this.authToken) {
				console.log('[SocketManager] Rejoin with sessionId');
				sock.emit('rejoin', sessionId);
			} else {
				console.log('[SocketManager] Join as:', this.username);
				sock.emit('join', this.username);
			}

			// Calls readmit after authoritative init, independently of the
			// optional outbound queue. Presence emit order is not admission.

			// Fetch server-side custom emotes (merged into the picker store).
			sock.emit('get-emojis');
			// Fetch the assignable badge catalog (falls back to the client
			// mirror until this arrives).
			sock.emit('get-badge-catalog');
		});

		sock.on('connect_error', (error) => {
			const msg = error?.message || String(error);
			console.error('[SocketManager] Connect error:', msg);
			// Namespace middleware denies admission before application events
			// exist. Preserve the same bounded refresh path as auth-failed.
			if (msg.startsWith('auth-failed:')) {
				void handleAuthRejection('auth-failed', { reason: msg.slice('auth-failed:'.length).trim() });
				return;
			}

			const errorInfo = classifyError(msg);

			if (errorInfo.fatal) {
				this.transition('failed');
				authStore.setAuthError(errorInfo.userMessage, errorInfo.errorType as any);
				return;
			}

			if (this.canTransition('reconnecting')) {
				this.scheduleReconnect();
			}
		});

		sock.on('disconnect', (reason, details) => {
			messageDeliveries.unconfirm(sock);
			callSocketDisconnected(sock);
			groupMembership.beginConnection();
			cancelGroupOperations(sock);
			console.log('[SocketManager] Disconnected:', reason, details);

			this.heartbeat.stop();

			switch (reason) {
				case 'io server disconnect':
				case 'io client disconnect':
					this.transition('disconnected');
					break;

				case 'ping timeout':
				case 'transport close':
				case 'transport error':
					if (this.canTransition('reconnecting')) {
						this.scheduleReconnect();
					}
					break;

				default:
					console.warn('[SocketManager] Unknown disconnect reason:', reason);
					if (this.canTransition('reconnecting')) {
						this.scheduleReconnect();
					}
			}
		});

		// Server-side auth rejections. Handshake middleware uses the
		// `auth-failed:` connect_error prefix; legacy auth-failed and auth-revoked
		// application events use the same path (invalid/expired/revoked tokens).
		// The socket token is dead even if the TCP layer is fine: try one silent refresh (which rotates the
		// access token), then reconnect with the fresh credential. If refresh
		// fails there is no valid session left — surface session-expired so
		// the app routes to login instead of retry-looping. For a guest that is
		// the end of the visit (authRejection.ts).
		const handleAuthRejection = async (event: string, payload?: { reason?: string } | null) => {
			console.warn(`[SocketManager] ${event}:`, payload?.reason || 'unknown reason');
			try { sock.disconnect(); } catch { /* already down */ }
			await placeIsKept();
			const server = getServerUrl();
			const generation = authSessionGeneration(server);
			const refused = (sock.auth as { token?: string } | undefined)?.token;
			const refreshed = await tryRefresh();
			// Signed out, or in as someone else, while that was running: not this session's business.
			if (this.socketInstance !== sock || getServerUrl() !== server || authSessionGeneration(server) !== generation) return;
			const outcome = authRejectionOutcome({
				refreshed,
				replaced: Boolean(refused) && getAuthToken() !== refused,
				hasAccessToken: Boolean(getAuthToken()),
				hasRefreshToken: Boolean(getRefreshToken()),
				temporaryGuest: isTemporaryGuestSession()
			});
			if (outcome === 'reconnect' || outcome === 'retry') {
				this.authToken = getAuthToken() || this.authToken;
				// Our own disconnect() above moved a live connection to 'disconnected', and nothing
				// reconnects from there: the member would sit in a dead app with a good token.
				if (this.state === 'disconnected') this.transition('connecting');
				if (this.canTransition('reconnecting')) this.scheduleReconnect();
			} else if (outcome === 'guest_ended') {
				if (placeWasKept(server)) authStore.setAuthError('You kept this place. Sign in with your password.', 'guest_kept');
				else authStore.setAuthError('Your guest visit has ended.', 'guest_ended');
			} else if (outcome === 'session_expired') {
				authStore.setAuthError('Your session has expired. Please log in again.', 'session_expired');
			}
		};
		void handleAuthRejection; // bound below per-event

		sock.on('auth-failed', (payload?: { reason?: string }) => void handleAuthRejection('auth-failed', payload));
		sock.on('auth-revoked', (payload?: { reason?: string }) => void handleAuthRejection('auth-revoked', payload));

		const engine = sock.io?.engine;
		if (engine) {
			let changing = false;
			engine.on('upgrading', () => { changing = true; });
			engine.on('upgrade', (transport) => {
				changing = false;
				this.brokeInTheChange = 0;
				console.log('[SocketManager] Transport upgraded to:', transport.name);
			});
			// Polling stops as soon as the websocket has answered. If that one breaks off before it has taken
			// over, the library goes on with neither: nothing leaves and nothing comes, and it notices only
			// when the next ping is missing, up to 45 seconds later.
			engine.on('upgradeError', () => {
				if (!changing || engine.readyState !== 'open' || this.socketInstance !== sock) return;
				console.warn('[SocketManager] The websocket broke off before it took over, connecting anew');
				this.brokeInTheChange += 1;
				this.startOver();
			});

			engine.on('packet', () => {
				this.heartbeat.recordPong();
			});
		}

		this.bindStateEventListeners(sock);
	}

	private bindStateEventListeners(sock: Socket): void {
		const realm = groupMembership.realm();
		const server = getServerUrl();
		const generation = authSessionGeneration(server);
		const currentConnection = () => this.socketInstance === sock && groupMembership.realm() === realm &&
			authSessionGeneration(server) === generation;
		// All channel-scoped content enters through this fence. Membership
		// control events must bypass it so an explicit newer re-add can grant a
		// fresh lifecycle; a delayed content event cannot do so.
		/** Rooms deleted or closed for this person since the connection began. */
		const gone = new Set<string>();
		const controls = new Set(['group-created', 'group-channel-added', 'group-membership-updated', 'group-removed']);
		const on = (event: string, listener: (...args: any[]) => void) => sock.on(event, (...args: any[]) => {
			if (!currentConnection()) return;
			const id = args[0]?.channelId;
			if (!controls.has(event) && typeof id === 'string' && !groupMembership.acceptsContent(id)) return;
			listener(...args);
		});
		type Ring = { ringId?: string; userId?: string; username?: string; isVideoCall?: boolean; channelId?: string; channelName?: string; routes?: unknown };
		const sameCall = (one: Ring, other: Ring) => one.channelId === other.channelId && (Boolean(one.channelId) || one.userId === other.userId);
		const startRinging = (call: Ring) => {
			const ring = {
				ringId: call.ringId,
				userId: call.userId!,
				username: call.username || 'User',
				isVideoCall: Boolean(call.isVideoCall),
				channelId: call.channelId,
				channelName: call.channelName,
				// Direct calls only: the caller's route offer for the handshake.
				routes: call.channelId ? undefined : parseDirectRoutes(call.routes) ?? undefined
			};
			incomingCall.set(ring);
			// The word that the caller has given up may never get here.
			setTimeout(() => { if (get(incomingCall) === ring) incomingCall.set(null); }, INCOMING_RING_LIMIT_MS);
		};
		on('init', (payload: {
			channels?: Channel[];
			users?: User[] | Record<string, User>;
			serverMembers?: User[] | Record<string, User>;
			roleDefinitions?: unknown[];
			voiceState?: Record<string, unknown>;
			ringing?: Ring[];
			downtime?: unknown;
			guestPlace?: unknown;
			knowsRepeats?: string;
		}) => {
			guestPlace.set(readGuestPlace(payload?.guestPlace));
			setGuestLeavesForGood(isTemporaryGuestSession() && !readGuestPlace(payload?.guestPlace));
			noteKnowsRepeats(sock, payload?.knowsRepeats);
			setDowntime(payload?.downtime);
			_restartHistoryRequests();
			_resetPendingReorders();
			void refreshRoleHolders();
			aiListChanged();
			// Empty only at the start, and after somebody signed out.
			const before = get(channels);
			const inUse = before.length > 0;
			const wasOpen = before.find((room) => room.id === get(currentChannel));
			// This list does not say the rules of a voice room. Those known here stand until they have been asked for anew.
			const voiceRules = new Map(before.map((room) => [room.id, room.voiceSettings]));
			const offered = dedupeByIdKey(normalizeChannelList(payload?.channels)).map((room) =>
				room.voiceSettings || !voiceRules.get(room.id) ? room : { ...room, voiceSettings: voiceRules.get(room.id) });
			const nextChannels = offered.filter(channel => channel.type !== 'group' || (realm && groupMembership.apply(channel, realm)));
			if (realm) {
				const present = new Set(nextChannels.filter(channel => channel.type === 'group').map(channel => channel.id));
				const known = new Set([...groupMembership.knownGroups(), ...get(channels).filter(channel => channel.type === 'group').map(channel => channel.id)]);
				for (const id of known) if (!present.has(id)) groupMembership.revoke(id, null, realm);
				groupMembership.finishInit(realm);
				groupsAreKnown();
			}
			// What became of a ring that an earlier connection brought: the server says here what still
			// rings. An older one does not; there the ring goes on until its limit.
			if (Array.isArray(payload?.ringing)) {
				const still = payload.ringing.filter(call => {
					if (!call?.userId || (call.channelId && !groupMembership.acceptsContent(call.channelId))) return false;
					if (!wasDeclined(realm, call.ringId)) return true;
					sock.emit('call-reject', { callerId: call.userId, channelId: call.channelId, ringId: call.ringId });
					return false;
				});
				const ringing = get(incomingCall);
				const again = ringing && still.find(call => sameCall(call, ringing));
				if (again) startRinging(again);
				else {
					incomingCall.set(null);
					// Nobody is told "busy" here: it may be the call this device is just answering.
					if (still[0] && !get(outgoingCall) && !get(activeCallSessionId)) startRinging(still[0]);
				}
			}
			for (const channel of nextChannels) if (channel.type === 'group') updateGroupPanels(channel);
			for (const room of nextChannels) if (room.autoDeleteAfter !== undefined) _saidLive('time', room.id);
			channels.set(nextChannels.map((room) => _keepTyped(room.id, room)));
			_updatePinnedChannels();
			// A DM deleted on another device while this one was away, or a room that was deleted or closed for
			// this person: it is not in the list any more, so nothing of it may stay on the screen either.
			if (Array.isArray(payload?.channels)) {
				for (const id of roomsHere()) {
					if (nextChannels.some((channel) => channel.id === id)) continue;
					if (id.startsWith('dm-')) dropDm(id);
					else letGoOf(id);
				}
			}
			// WO-5: channel sessions register with the raw channel id as a
			// placeholder name (channels load async). Now that the list is
			// hydrated, resolve real names on any live call sessions so
			// cards/labels stop showing "ch_…" ids.
			backfillCallSessionChannelNames(nextChannels);

			const known = (id: string | null) => Boolean(id) && nextChannels.some((channel) => channel.id === id);
			const active = get(currentChannel);
			const remembered = readLastChannel();
			// After a lost connection the open room stays open. The remembered one is where to begin, and all tabs share it.
			const open = inUse && known(active) ? active
				: known(remembered) ? remembered! : known(active) ? active : nextChannels.length > 0 ? landingRoom(nextChannels) : '';
			if (wasOpen && !known(wasOpen.id) && Array.isArray(payload?.channels)) sayRoomGone(wasOpen, open);
			moveOnTo(open);
			// And every other room that is on screen, private chats above all: what came while the connection
			// was down is not in it, and nothing would say so.
			for (const id of roomsOnScreen()) {
				if (known(id)) void joinChannel(id).then((admitted) => { if (!admitted) sendAway(id); });
			}

			_setUsers(payload?.users || []);
			// Names a guest was given for old posts outlive a reconnect; clearAccountRoster drops them
			// with everything else when the server or the account changes.
			const named = get(serverMembers).filter((user) => user.nameOnly);
			_setServerMembers(payload?.serverMembers || []);
			if (named.length) serverMembers.update((current) => nameMembers(current, { people: named }));
			_setRoleDefinitions((payload?.roleDefinitions || []) as any[]);

			// Re-assert the locally stored presence choice (away/busy/invisible
			// survive reloads and reconnects; active is the server default).
			restorePresence();

			const allUsers = [
				...normalizeUserList(payload?.users),
				...normalizeUserList(payload?.serverMembers)
			];
			// R8: resolve self by account; if init roster lags (common for guests),
			// synthesize a provisional currentUser so BL ProfileCard never shows blank/Unknown.
			const joinName = this.username.trim();
			let me = selfInRoster(allUsers, getStoredDbUserId(server), joinName);
			if (!me && joinName) {
				const sockId = typeof sock.id === 'string' && sock.id ? sock.id : `guest-${Date.now()}`;
				me = {
					id: sockId,
					username: joinName,
					handle: joinName,
					color: '#98D8C8',
					status: 'active',
					highestRole: 'guest'
				};
				upsertUser(users, me);
				upsertUser(serverMembers, me);
			}
			_setCurrentUser(me);
			// An updated client must advertise its encryption device even when the
			// user has not opened a DM yet. Otherwise the other participant cannot
			// enable the default encryption policy for a new conversation.
			if (me?.isRegistered) {
				void import('./e2ee').then(({ ensureE2eeDeviceRegistered }) => {
					if (currentConnection()) return ensureE2eeDeviceRegistered();
				}).catch(() => {
					// The conversation surface retries and shows the actionable error.
				});
			}
			// The initial channel list contains existing conversations, but their
			// messages have not been loaded. Fetch one durable row per conversation
			// so previews and ordering survive a reload on both devices.
			for (const channel of nextChannels) {
				if (channel.type === 'dm' || channel.type === 'group') loadDmPreview(channel.id);
			}

			if (payload?.voiceState) _setVoiceRooms(payload.voiceState);

			console.log('[SocketManager] Init received:', {
				channels: nextChannels.length,
				users: normalizeUserList(payload?.users).length,
				serverMembers: normalizeUserList(payload?.serverMembers).length
			});
			void drainOutboundQueue();
			_askAboutUnanswered();
			void callSocketInitialized(sock);
		});
		// Only the newest request may write the list: a slow older answer must not undo a newer one.
		let channelListRequest = 0;
		const refreshAccessibleChannels = (reloadOpenRoom = true, retry = true) => {
			const request = ++channelListRequest;
			const token = getAuthToken(server);
			if (!token) return;
			const known = new Set(get(channels).map(channel => channel.id));
			const again = () => {
				if (retry) setTimeout(() => { if (request === channelListRequest && currentConnection()) refreshAccessibleChannels(reloadOpenRoom, false); }, 2000 + Math.random() * 3000);
			};
			void fetch(`${server}/api/channels`, { headers: { Authorization: `Bearer ${token}` }, credentials: 'include' })
				.then(async response => {
					if (request !== channelListRequest || !currentConnection()) return;
					if (!response.ok) {
						// Everyone asks at about the same moment; behind one shared address the limit refuses some.
						if (response.status === 429 || response.status >= 500) again();
						return;
					}
					const data = await response.json();
					if (request !== channelListRequest || !currentConnection()) return;
					const previous = new Map(get(channels).map(channel => [channel.id, channel]));
					const visible = roomsAfterAnswer(known, [...previous.values()], normalizeChannelList(data.channels)).filter(channel => channel.type !== 'group' || (realm && groupMembership.acceptsContent(channel.id)));
					const allowed = new Set(visible.map(channel => channel.id));
					for (const channel of previous.values()) {
						if (channel.type === 'voice' && !allowed.has(channel.id)) {
							void import('./calling').then(({ handleForcedVoiceLeave }) =>
								currentConnection() ? handleForcedVoiceLeave(sock, channel.id) : undefined
							).catch(error => console.warn('[Socket] Could not close revoked voice channel:', error));
						}
					}
					channels.set(visible.map(channel => roomOverKnown(previous.get(channel.id), _keepTyped(channel.id, channel))));
					for (const id of roomsHere()) if (!allowed.has(id)) letGoOf(id);
					channelMessages.update(current => withoutRooms(current, id => !allowed.has(id)));
					_updatePinnedChannels();
					const active = get(currentChannel);
					if (!allowed.has(active)) {
						const next = visible.find(channel => channel.type !== 'category')?.id ?? '';
						sayRoomGone(previous.get(active), next);
						moveOnTo(next);
						if (next) joinChannel(next);
					} else if (active && reloadOpenRoom) joinChannel(active);
				}).catch(again);
		};
		// Someone made a room this person may see. Only the list changes.
		// Spread over a short moment, and one request for several new rooms.
		let newRoomTimer: ReturnType<typeof setTimeout> | null = null;
		on('channel-created', () => {
			newRoomTimer ??= setTimeout(() => {
				newRoomTimer = null;
				if (currentConnection()) refreshAccessibleChannels(false);
			}, 200 + Math.random() * 1300);
		});
		on('channel-access-policy-updated', (payload?: ChannelAccessPolicyUpdate) => {
			void refreshRoleHolders();
			if (!accessPolicyUpdateRefreshesRooms(payload, get(currentUser)?.dbUserId)) return;
			channelAccessPolicyVersion.update(version => version + 1);
			refreshAccessibleChannels();
		});
		// A reaction gave or took a role (role reactions). The shell says so; this module raises no toasts.
		on('reaction-role-changed', (payload: { roleName?: string; granted?: boolean; error?: string }) => {
			if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('wabi-reaction-role-changed', { detail: payload ?? {} }));
		});
		on('channel-access-revoked', (payload: { channelId?: string }) => {
			if (payload?.channelId) {
				const revoked = payload.channelId;
				const old = get(channels).find(channel => channel.id === revoked);
				channels.update(current => current.filter(channel => channel.id !== revoked));
				gone.add(revoked);
				letGoOf(revoked);
				if (get(currentChannel) === revoked) {
					const next = get(channels).find(channel => channel.type !== 'category')?.id ?? '';
					sayRoomGone(old, next);
					moveOnTo(next);
					if (next) joinChannel(next);
				}
				if (old?.type === 'voice') {
					void import('./calling').then(({ handleForcedVoiceLeave }) =>
						currentConnection() ? handleForcedVoiceLeave(sock, revoked) : undefined
					).catch(error => console.warn('[Socket] Could not close revoked voice channel:', error));
				}
			}
			refreshAccessibleChannels();
		});

		const upsertChannel = (channel: Channel | undefined) => {
			const normalized = normalizeChannel(channel);
			if (!normalized?.id || !currentConnection()) return false;
			if (normalized.type === 'group') {
				if (!realm || !groupMembership.apply(normalized, realm)) return false;
				updateGroupPanels(normalized);
			}
			channels.update((current) => {
				const existingIndex = current.findIndex((candidate) => candidate.id === normalized.id);
				if (existingIndex === -1) return [...current, normalized];
				return current.map((candidate, index) =>
					index === existingIndex ? { ...candidate, ...normalized } : candidate
				);
			});
			_updatePinnedChannels();
			// Late-arriving channel (created after join) can still resolve a
			// raw-id placeholder on a live call session.
			backfillCallSessionChannelNames([normalized]);
			return true;
		};

		on('dm-created', (payload: { channel?: Channel; channelId?: string }) => {
			upsertChannel(payload?.channel);
			const cid = payload?.channel?.id ?? payload?.channelId;
			if (cid) joinChannel(cid);
		});

		on('dm-channel-added', (payload: { channel?: Channel; channelId?: string }) => {
			upsertChannel(payload?.channel);
			const cid = payload?.channel?.id ?? payload?.channelId;
			if (cid) joinChannel(cid);
		});

		on('group-created', (payload: { channel?: Channel; channelId?: string }) => {
			if (!upsertChannel(payload?.channel)) return;
			const cid = payload?.channel?.id ?? payload?.channelId;
			if (cid) joinChannel(cid);
		});

		on('group-channel-added', (payload: { channel?: Channel; channelId?: string }) => {
			if (!upsertChannel(payload?.channel)) return;
			const cid = payload?.channel?.id ?? payload?.channelId;
			if (cid) joinChannel(cid);
		});

		on('group-membership-updated', (payload: { channel?: Channel }) => { upsertChannel(payload?.channel); });
		on('group-removed', (payload: { channelId?: string; membershipRevision?: string }) => {
			if (!realm || typeof payload?.channelId !== 'string' || !payload.channelId || membershipRevision(payload.membershipRevision) === null) return;
			if (groupMembership.revoke(payload.channelId, payload.membershipRevision!, realm)) {
				const timer = this.typingClearTimers.get(payload.channelId);
				if (timer) clearTimeout(timer);
				this.typingClearTimers.delete(payload.channelId);
			}
		});

		on('dm-error', (payload: { error?: string; channelId?: string }) => {
			console.warn('[socket] dm-error', payload?.channelId, payload?.error);
			if (payload?.channelId) _chatAnswered(sock, payload.channelId, payload.error ?? '');
		});

		/** Drop a DM this account deleted: from the lists, from memory and from the screen. */
		const dropDm = (channelId: string) => {
			const wasOpen = get(currentChannel) === channelId;
			gone.add(channelId);
			removeConversationView(channelId);
			const next = get(currentChannel);
			if (wasOpen && next) joinChannel(next);
		};
		on('dm-deleted', (payload: { channelId?: string }) => {
			const id = payload?.channelId;
			if (!id) return;
			dropDm(id);
			_chatAnswered(sock, id);
			// A new chat of the same people gets the same id, and starts without this one's pin.
			void import('./pinDms').then(({ setPinnedDm }) => setPinnedDm(id, false)).catch(() => {});
		});

		/** A live room nobody here is inside of. The server goes on telling who was in it once what is said there: heard, not kept. */
		const passedBy = (channelId: string): boolean =>
			!insideRoom(channelId) && isLiveRoom(get(channels).find((channel) => channel.id === channelId));

		on('channel-messages', (payload: { channelId?: string; messages?: Message[]; hasMore?: boolean }) => {
			if (!payload?.channelId) return;
			const channelId = payload.channelId;
			// The answer to a visit, after the room was deleted or closed for this person meanwhile, or they went out of it.
			if (gone.has(channelId) && !get(channels).some((channel) => channel.id === channelId)) return;
			if (passedBy(channelId)) return;
			loadPins(channelId);
			const raw = Array.isArray(payload.messages) ? payload.messages : [];
			const sanitized = dedupeMessagesKeepOrder(raw.map(scopedMessageCorrelation));
			const serverIds = new Set(sanitized.map((m) => String(m.id || '').trim()).filter(Boolean));
			const serverClientIds = new Set(
				sanitized
					.map((m) => m.clientMessageId)
					.filter((id): id is string => Boolean(id && String(id).trim()))
			);
			const before = rowsAt(get(channelMessages), channelId);
			// A view whose reader is further back keeps its place.
			const keys = runsOf(channelId).filter((key) => _acceptsSnapshot(key));
			// The latest end first: a view that has no rows of its own yet begins with it.
			for (const key of keys) channelMessages.update((state) => {
				const previous = rowsAt(state, key) || [];
				const pendingLocal = previous.filter((m) => {
					// Not a stored message with a change of ours still on its way: that one has its place in the room.
					if (!isLocalRow(m)) return false;
					const mid = String(m.id || '').trim();
					if (mid && serverIds.has(mid)) return false;
					if (m.clientMessageId && serverClientIds.has(m.clientMessageId)) return false;
					return true;
				});
				const held = new Map(previous.flatMap((m) => [m.id, m.clientMessageId].filter(Boolean).map((id) => [String(id), m] as const)));
				const readable = sanitized.map((m) => {
					const known = held.get(String(m.id || '')) ?? held.get(String(m.clientMessageId || ''));
					// A restarted server has forgotten the name this device gave the message. The row goes by it.
					return keepE2eeRead(known, known?.clientMessageId && !m.clientMessageId ? { ...m, clientMessageId: known.clientMessageId } : m);
				});
				const merged =
					pendingLocal.length > 0
						? dedupeMessagesKeepOrder([...readable, ...pendingLocal])
						: readable;
				return { ...state, [key]: merged };
			});
			for (const key of keys) _snapshotApplied(key, sanitized, payload.hasMore === true);
			_roomArrived(channelId, sanitized, before);
			_roomOfEdits(channelId, sanitized, true);
		});

		on('history-loaded', (payload: {
			channelId?: string; requestId?: string; messages?: Message[]; hasMore?: boolean; hasNewer?: boolean
		}) => {
			const channelId = payload?.channelId;
			if (!channelId || _messageOfEdit(payload) || !_awaitsHistory(channelId, payload.requestId)) return;
			const incoming = dedupeMessagesKeepOrder(
				(Array.isArray(payload.messages) ? payload.messages : []).map(scopedMessageCorrelation)
			);
			const put = (page: Message[]) => {
				const request = _completeHistoryRequest(channelId, payload.requestId);
				if (!request) return;
				_applyHistoryPage(request, page, payload, mergeHistoryMessages);
				_roomOfEdits(channelId, page, false);
			};
			// The page still counts as on its way while this device opens it: the room, the account or
			// the server may change meanwhile, and then nobody waits for it.
			if (incoming.some((message) => isE2eeEnvelopeText(message.text))) void openEnvelopes(channelId, incoming).then(put);
			else put(incoming);
		});
		on('pins-loaded', (payload: { channelId?: string; messages?: Message[] }) => {
			// An answer can come after the room was left or deleted here.
			if (!payload?.channelId || !get(channels).some((channel) => channel.id === payload.channelId) || passedBy(payload.channelId)) return;
			if (Array.isArray(payload.messages)) void _pinsLoaded(payload.channelId, payload.messages.filter(isRenderableMessage));
		});
		on('history-error', (payload: { channelId?: string; requestId?: string; code?: string; error?: string }) => {
			if (_messageOfEdit(payload ?? {})) return;
			if (payload?.channelId) _refuseHistoryRequest(payload.channelId, payload.requestId, payload.code);
			console.warn('[socket] history-error', payload?.channelId, payload?.error);
		});

		on('message', (payload: { channelId?: string; message?: Message }) => {
			if (!payload?.channelId || !payload.message) return;
			if (!isRenderableMessage(payload.message)) {
				console.warn('[socket] Dropping malformed message payload', payload.message);
				return;
			}
			const channelId = payload.channelId;
			const message = scopedMessageCorrelation(payload.message);
			const own = isOwnMessage(message, get(currentUser));
			_aiSeenMessage(channelId, message, own);
			// Nobody here is inside: it is counted, and its words go nowhere. What this person wrote there still finds its own row.
			if (!own && passedBy(channelId)) {
				if (get(currentChannel) !== channelId) _incrementUnreadCount(channelId, message.id);
				return;
			}
			_noteArrival(channelId, message.id);
			_dropOwnBelowGap(channelId, message.clientMessageId);
			const at = (rows: Message[]) => rows.findIndex((candidate) => isSameMessageRow(candidate, message));
			const before = get(channelMessages);
			const inserted = !runsOf(channelId).some((key) => at(before[key] || []) >= 0);
			// Not added below older rows while the ones between are not shown; still counted as unread.
			channelMessages.update((state) => inRuns(state, runsOf(channelId), (rows, key) => {
				const index = at(rows);
				if (index < 0 && !_acceptsNewMessage(key)) return rows;
				return unsentLast(dedupeMessagesKeepOrder(byItsTime(index >= 0
					? rows.map((candidate, i) => (i === index ? mergeMessageRow(candidate, message) : candidate))
					: [...rows, message], message.id)));
			}));
			// Also for a message of our own, which was drawn as it was written.
			boundHistory(channelId);
			_messageArrived(channelId, message);
			if (inserted && !own && get(currentChannel) !== channelId) {
				_incrementUnreadCount(channelId, message.id);
			}
			if (passedBy(channelId)) _letGoOfLiveRoom(channelId);
		});

		on('message-accepted', (raw: unknown) => {
			const payload = parseMessageAcceptance(raw);
			if (!payload) return;
			messageDeliveries.settle(sock, payload);
			_noteArrival(payload.channelId, payload.messageId);
			_dropOwnBelowGap(payload.channelId, payload.clientMessageId);
			_accepted(payload);
			// Written in a live room and left before the server had it: nothing keeps it here now.
			if (passedBy(payload.channelId)) _letGoOfLiveRoom(payload.channelId);
			const db = getWabiDB();
			void db?.settleMessageReceipt(payload.channelId, payload.clientMessageId, realm, { status: 'synced', as: { messageId: payload.messageId, timestamp: payload.timestamp } })
				.catch(error => console.warn('[queue] Could not record message acceptance', error));
		});
		on('message-error', (raw: unknown) => {
			const failure = parseMessageFailure(raw);
			if (!failure) return;
			// The server does not know either whether it was written, or refuses one that went a second time.
			// That is found out like an answer that never came.
			if (failure.outcome === 'unknown' || _wentAgain(sock, failure.clientMessageId)) { messageDeliveries.unconfirm(sock, failure); return; }
			failure.error = sendRefusalText(raw) ?? failure.error;
			messageDeliveries.settle(sock, failure);
			_messageRefused(failure);
		});
		on('message-deleted', (payload: { channelId?: string; messageId?: string }) => {
			if (!payload?.channelId || !payload.messageId) return;
			forgetFilesOfMessage(payload.channelId, payload.messageId);
			settlePendingDelete(payload.messageId);
			_deleteAnswered(sock, payload.messageId);
			_removeOptimisticMessage(payload.channelId, payload.messageId);
			_messageWithEditGone(payload.channelId, payload.messageId);
			_noteHistoryChange(payload.channelId, payload.messageId, 'gone');
			_notePin(payload.channelId, payload.messageId, 'gone');
		});

		on('channel-messages-cleared', (payload: { channelId?: string }) => {
			if (!payload?.channelId) return;
			const channelId = payload.channelId;
			forgetMediaCopies();
			// What this person could not send is no history.
			channelMessages.update((state) => inRuns(state, runsOf(channelId), (rows) => rows.filter(isLocalRow)));
			_historyCleared(channelId);
			_setPins(channelId, []);
		});

		// Also for a conversation that nobody has open here: what this device knew of it no longer holds.
		on('e2ee-room-updated', (payload: { channelId?: string; enabled?: boolean }) => {
			const id = payload?.enabled && payload.channelId;
			if (!id) return;
			// At once: the rest has to be loaded first, and until then nothing that waits may leave readable.
			forgetReadable(id);
			void import('./dm/dmE2eeState').then(({ encryptionIsOn }) => encryptionIsOn(id)).catch(() => {});
		});

		on('channel-updated', (payload: any) => {
			const id = payload?.channelId || payload?.id;
			if (!id) return;
			const now = _keepTyped(id, {
				...(payload.name != null ? { name: payload.name } : {}),
				...(payload.description != null ? { description: payload.description } : {}),
				...(payload.forceSpoiler != null ? { forceSpoiler: payload.forceSpoiler } : {}),
				...('autoDeleteAfter' in payload ? { autoDeleteAfter: payload.autoDeleteAfter ?? null } : {})
			});
			if ('autoDeleteAfter' in payload) _saidLive('time', id);
			channels.update((list) => list.map((ch) => (ch.id === id ? { ...ch, ...now } : ch)));
			// Renames propagate to live call session labels too.
			if (typeof payload?.name === 'string' && payload.name.trim()) {
				backfillCallSessionChannelNames([{ id, name: payload.name }]);
			}
		});

		on('channel-deleted', (payload: { channelId?: string; channelIds?: string[] }) => {
			const deletedId = payload?.channelId;
			if (!deletedId) return;
			const all = get(channels);
			const wasOpen = all.find((room) => room.id === get(currentChannel));
			const removed = descendantIds(all, deletedId);
			for (const id of payload.channelIds || []) removed.add(id);
			removed.add(deletedId);
			forgetMediaCopies();
			channels.update((list) => list.filter((c) => !removed.has(c.id)));
			for (const id of removed) { gone.add(id); letGoOf(id); }
			if (get(selectedDmChannelId) && removed.has(get(selectedDmChannelId) as string)) {
				selectedDmChannelId.set(null);
				dmOtherUser.set(null);
				selectedGroupChannel.set(null);
			}
			if (get(centerDmChannelId) && removed.has(get(centerDmChannelId) as string)) {
				centerDmChannelId.set(null);
				centerDmOtherUser.set(null);
				centerGroupChannel.set(null);
			}
			_updatePinnedChannels();
			const active = get(currentChannel);
			if (removed.has(active)) {
				const next = landingRoom(get(channels));
				// Whoever deletes a room knows it.
				if (!_isDeleting(deletedId)) sayRoomGone(wasOpen, next, true);
				moveOnTo(next);
				if (next) joinChannel(next);
			}
		});

		on('channels-reordered', (payload: { channels?: { id: string; position?: number; parentId?: string | null }[] }) => {
			const reorderList = payload?.channels;
			if (!Array.isArray(reorderList) || reorderList.length === 0) return;
			settlePendingReorder(reorderList);
			channels.update((list) =>
				list.map((ch) => {
					const update = reorderList.find((r) => r.id === ch.id);
					if (!update) return ch;
					const next: Channel = { ...ch };
					if (update.position != null) next.position = update.position;
					// null parentId = leave folder (must clear, not leave stale)
					if ('parentId' in update) {
						next.parentId = update.parentId ?? undefined;
					}
					return next;
				})
			);
		});

		// The toast comes from SURFACED_SOCKET_ERRORS; this undoes the refused batch on screen.
		on('reorder-channels-error', () => rejectPendingReorder());

		on('join-error', (payload: { channelId?: string; error?: string }) => {
			if (!payload?.channelId) return;
			_didNotOpen(payload.channelId);
			_roomNotGiven(payload.channelId, payload.error);
		});

		on('edit-error', (payload: { messageId?: string; channelId?: string; code?: string; error?: string; until?: string }) => {
			console.warn('[socket] edit-error', payload?.messageId, payload?.code, payload?.error);
			if (!_editRefused(payload ?? {})) surfaceSocketError('edit-error', { error: editRefusalText(payload) ?? payload?.error });
		});

		on('delete-error', (payload: { messageId?: string; channelId?: string; code?: string; error?: string }) => {
			console.warn('[socket] delete-error', payload?.messageId, payload?.error);
			if (!_deleteRefused(sock, payload ?? {})) surfaceSocketError('delete-error', payload);
		});

		on('message-edited', (payload: { channelId?: string; messageId?: string; newText?: string }) => {
			if (!payload?.channelId || !payload.messageId || payload.newText === undefined) return;
			_noteHistoryChange(payload.channelId, payload.messageId, 'changed');
			_notePin(payload.channelId, payload.messageId, 'changed');
			// The writer has corrected it once more since, and that is what they go on seeing.
			if (_messageEdited(payload.messageId, payload.newText)) return;
			_updateOptimisticMessage(payload.channelId, (message) => message.id === payload.messageId, {
				text: payload.newText,
				isEdited: true,
				// Marked places and pages are positions in the old text.
				entities: undefined,
				deliveryState: undefined,
				deliveryError: undefined,
				deliveryOutcome: undefined
			});
		});

		on('message-pinned', (payload: { channelId?: string; messageId?: string; isPinned?: boolean }) => {
			if (!payload?.channelId || !payload.messageId || payload.isPinned === undefined) return;
			_notePin(payload.channelId, payload.messageId, payload.isPinned ? 'pinned' : 'gone');
			_noteHistoryChange(payload.channelId, payload.messageId, 'changed');
			_updateOptimisticMessage(payload.channelId, (message) => message.id === payload.messageId, {
				isPinned: payload.isPinned
			});
		});

		on('pin-error', (payload: { messageId?: string; error?: string }) => {
			console.warn('[socket] pin-error', payload?.messageId, payload?.error);
			surfaceSocketError('pin-error', payload);
		});

		// Backend rejection surfaces — avoid silent no-ops for channel/moderation ops.
		const surfaceSocketError = (event: string, payload: { error?: string } | undefined) => {
			const msg = limitRefusalText(payload) || payload?.error || event;
			console.warn(`[socket] ${event}`, msg);
			if (typeof window !== 'undefined') {
				// Lightweight user-facing signal without a toast dependency.
				window.dispatchEvent(
					new CustomEvent('wabi-socket-error', { detail: { event, message: msg } })
				);
			}
		};
		for (const evt of SURFACED_SOCKET_ERRORS) {
			sock.on(evt, (payload: { error?: string }) => surfaceSocketError(evt, payload));
		}

		// Server-side custom emote list (upload/delete broadcast) -> picker store.
		on('emojis-list', (serverEmotes: ServerEmote[]) => {
			mergeServerEmotes(Array.isArray(serverEmotes) ? serverEmotes : [], server);
		});

		on('delete-emoji-success', (payload: { name?: string }) => {
			if (payload?.name) removeServerEmote(payload.name);
		});

		on('emoji-reaction-added', (payload: { channelId?: string; messageId?: string; userId?: number; emojiId?: string }) => {
			if (!payload?.channelId || !payload.messageId || !payload.emojiId) return;
			if (!Number.isSafeInteger(payload.userId) || (payload.userId ?? 0) <= 0) return;
			_noteHistoryChange(payload.channelId, payload.messageId, 'changed');
			const userIdStr = `user-${payload.userId}`;
			channelMessages.update((state) => inRuns(state, runsOf(payload.channelId!), (messages) => {
				if (!messages.some((msg) => msg.id === payload.messageId)) return messages;
				return messages.map((msg) => {
					if (msg.id !== payload.messageId) return msg;
					const reactions = { ...(msg.reactions || {}) };
					const users = reactions[payload.emojiId!] || [];
					if (!users.includes(userIdStr)) {
						reactions[payload.emojiId!] = [...users, userIdStr];
					}
					return { ...msg, reactions };
				});
			}));
		});

		on('emoji-reaction-removed', (payload: { channelId?: string; messageId?: string; userId?: number; emojiId?: string }) => {
			if (!payload?.channelId || !payload.messageId || !payload.emojiId) return;
			if (!Number.isSafeInteger(payload.userId) || (payload.userId ?? 0) <= 0) return;
			_noteHistoryChange(payload.channelId, payload.messageId, 'changed');
			const userIdStr = `user-${payload.userId}`;
			channelMessages.update((state) => inRuns(state, runsOf(payload.channelId!), (messages) => {
				if (!messages.some((msg) => msg.id === payload.messageId)) return messages;
				return messages.map((msg) => {
					if (msg.id !== payload.messageId) return msg;
					const reactions = { ...(msg.reactions || {}) };
					const users = reactions[payload.emojiId!];
					if (!users) return { ...msg, reactions };
					const filtered = users.filter((uid) => uid !== userIdStr);
					if (filtered.length === 0) {
						delete reactions[payload.emojiId!];
					} else {
						reactions[payload.emojiId!] = filtered;
					}
					return { ...msg, reactions };
				});
			}));
		});

		on('typing', (payload: { channelId?: string; usernames?: string[]; userIds?: string[] }) => {
			if (!payload?.channelId) return;
			const typingUsers = payload.userIds || payload.usernames || [];
			_setTypingUsers(payload.channelId, typingUsers);

			const previous = this.typingClearTimers.get(payload.channelId);
			if (previous) clearTimeout(previous);
			this.typingClearTimers.set(payload.channelId, setTimeout(() => {
				_clearTypingUsers(payload.channelId as string);
				this.typingClearTimers.delete(payload.channelId as string);
			}, 3500));
		});

		on('ai-seen', (payload: unknown) => _aiSeen(payload));
		// Only the page that shows the chats of the person's computer listens, and then asks for what is new.
		on('my-computer', () => window.dispatchEvent(new CustomEvent('wabi-my-computer')));

		on('user-joined', (user: User) => {
			if (!user?.id) return;
			upsertUser(users, user);
			upsertUser(serverMembers, user);
			// R8: when self finally arrives (or re-joins), promote to currentUser so
			// guest name / id / roles replace any provisional hydrate.
			const joinName = this.username.trim().toLowerCase();
			const isSelfByName =
				Boolean(joinName) && user.username?.trim().toLowerCase() === joinName;
			const isSelfBySocket = Boolean(sock.id) && user.id === sock.id;
			if (isSelfByName || isSelfBySocket) {
				_setCurrentUser(user);
			}
		});

		on('user-role-updated', (payload: unknown) => {
			const update = parseServerRoleUpdate(payload);
			if (!update) return;
			users.update((list) => list.map((user) => applyServerRoleUpdate(user, update)));
			serverMembers.update((list) => list.map((user) => applyServerRoleUpdate(user, update)));
			currentUser.update((user) => user ? applyServerRoleUpdate(user, update) : user);
		});

		on('user-updated', (user: User) => {
			if (!user?.id) return;
			upsertUser(users, user);
			upsertUser(serverMembers, user);
			if (!isCurrentUserProfile(user, get(currentUser), sock.id)) return;
			_mergeCurrentUserProfile({
				username: user.username,
				color: user.color,
				statusMessage: user.statusMessage,
				profilePicture: user.profilePicture,
				bannerUrl: user.bannerUrl,
				overlayUrl: user.overlayUrl,
				overlayScale: user.overlayScale,
				overlayOffsetX: user.overlayOffsetX,
				overlayOffsetY: user.overlayOffsetY,
				usernameFont: user.usernameFont,
				profilePage: user.profilePage,
				bio: user.bio
			});
		});

		// Self-selected presence: changes among visible states, plus this
		// account's own masked state (invisible arrives as "offline"). Match
		// by dbUserId when present — the sender's socket id differs from
		// roster ids.
		on('presence-changed', (payload: { id?: string; dbUserId?: number; status?: string }) => {
			if (!payload?.status) return;
			const matches = (u: { id: string; dbUserId?: number | null }): boolean =>
				(payload.dbUserId != null && u.dbUserId === payload.dbUserId) ||
				(payload.id != null && u.id === payload.id);
			// Only rebuild the array when a matched user's status actually
			// changes. Map-to-new-array on every presence tick fans out a new
			// reference to every subscriber (sidebar, user list, message
			// presence badges) even when nothing differed.
			const applyStatus = <T extends User>(list: T[]): T[] => {
				let changed = false;
				const next = list.map((u) => {
					if (!matches(u) || u.status === payload.status) return u;
					changed = true;
					return { ...u, status: payload.status as User['status'] };
				});
				return changed ? next : list;
			};
			users.update((list) => applyStatus(list));
			serverMembers.update((list) => applyStatus(list));
			const me = get(currentUser);
			if (me && matches(me) && me.status !== payload.status) {
				currentUser.set({ ...me, status: payload.status as User['status'] });
			}
		});

		on('profile-updated', (user: User) => {
			if (!user?.id) return;
			upsertUser(users, user);
			upsertUser(serverMembers, user);
			if (!isCurrentUserProfile(user, get(currentUser), sock.id)) return;
			_mergeCurrentUserProfile({
				username: user.username,
				color: user.color,
				statusMessage: user.statusMessage,
				profilePicture: user.profilePicture,
				bannerUrl: user.bannerUrl,
				overlayUrl: user.overlayUrl,
				overlayScale: user.overlayScale,
				overlayOffsetX: user.overlayOffsetX,
				overlayOffsetY: user.overlayOffsetY,
				usernameFont: user.usernameFont,
				profilePage: user.profilePage,
				bio: user.bio
			});
		});

		on('user-left', (payload: { id?: string }) => {
			if (!payload?.id) return;
			users.update((current) => current.filter((user) => user.id !== payload.id));
			serverMembers.update((current) => current.map((user) =>
				// A guest who left stays as a name on what they wrote, and out of the lists of people.
				// Not isGuestAccount: that file brings words along, and the sign-in page loads this one.
				user.id === payload.id ? { ...user, status: 'offline', ...((user.highestRole === 'guest' || user.isRegistered === false) && { nameOnly: true }) } : user
			));
		});

		// A guest's account ends with their visit, an AI's when it is disconnected; nobody stays behind in the lists.
		on('user-deleted', (payload: { dbUserId?: number }) => {
			if (!payload?.dbUserId) return;
			const { dbUserId } = payload;
			users.update((current) => current.filter((user) => user.dbUserId !== dbUserId));
			serverMembers.update((current) => endMember(current, dbUserId));
		});
		// The owner gave an AI another name.
		on('user-renamed', (payload: { dbUserId?: number; username?: string }) => {
			const { dbUserId, username } = payload ?? {};
			if (!dbUserId || !username) return;
			const named = (user: User) => (user.dbUserId === dbUserId ? { ...user, username } : user);
			users.update((current) => current.map(named));
			serverMembers.update((current) => current.map(named));
		});
		// To the owner: the table of AIs in Server Center reads differently now.
		on('ai-list-changed', aiListChanged);
		// The server goes down for an update soon, or does not after all.
		on('server-downtime', (payload: { downtime?: unknown }) => setDowntime(payload?.downtime));

		// To guests: who they started or stopped sharing a room with, and bare names. To everybody: an AI that was connected.
		on('members-visible', (payload: unknown) => {
			serverMembers.update((current) => mergeVisibleMembers(current, payload));
			users.update((current) => mergeVisibleMembers(current, { members: onlineSubset(payload) }));
		});
		on('members-hidden', (payload: unknown) => {
			const next = hideMembers(get(users), get(serverMembers), payload);
			users.set(next.users);
			serverMembers.set(next.serverMembers);
		});
		on('people-named', (payload: unknown) => serverMembers.update((current) => nameMembers(current, payload)));

		on('voice-channel-state', (payload: { channelId?: string; members?: any[] }) => {
			if (!payload?.channelId) return;
			const members: any[] = _setVoiceChannelMembers(payload.channelId, Array.isArray(payload.members) ? payload.members : []);
			// Phase 2.5: full-roster snapshots also populate the call session
			// model — without this, session participant lists stay empty until
			// the next incremental join/leave event.
			if (callSessionManager.get(payload.channelId)) {
				callSessionManager.setParticipants(
					payload.channelId,
					members
						.filter((m) => m && typeof m.userId === 'string')
						.map((m) => ({
							userId: m.userId as string,
							username: typeof m.username === 'string' ? m.username : '',
							isMuted: Boolean(m.isMuted),
							isListenOnly: Boolean(m.isListeningOnly)
						}))
				);
			}
			// Roster snapshots are observations, not new call intent. The call
			// owner/watchdog controls transport setup after correlated admission.
		});

		// The server moved this socket's voice presence (breakout move, moderator
		// drag, breakout close). Re-tune the local media session — the roster
		// move alone would leave the wabidb relay on the old channel's session.
		on('voice-self-moved', (payload: { fromChannelId?: string; toChannelId?: string }) => {
			if (!payload?.fromChannelId || !payload?.toChannelId) return;
			void import('./calling').then(({ handleForcedVoiceMove }) =>
				currentConnection() ? handleForcedVoiceMove(sock, payload.fromChannelId!, payload.toChannelId!) : undefined
			).catch((error) => console.warn('[Socket] Failed to handle voice move:', error));
		});

		// Staff muted, deafened or lifted something for this person while they are in the room.
		on('voice-self-restrictions', (payload: Record<string, unknown>) => {
			void import('./calling').then(({ handleVoiceRestrictions }) => {
				if (currentConnection()) handleVoiceRestrictions(sock, payload ?? {});
			}).catch((error) => console.warn('[Socket] Failed to apply voice restrictions:', error));
		});

		on('voice-self-kicked', (payload: { channelId?: string; userId?: string; reason?: string; until?: string | null }) => {
			if (!payload?.channelId) return;
			if (payload.reason === 'timeout') {
				// One event per room; the first one already leaves them all.
				if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(VOICE_REMOVED_EVENT, { detail: { channelId: payload.channelId, timeoutUntil: payload.until ?? null } }));
				void import('./calling').then(({ leaveVoiceRoomsForTimeout }) => currentConnection() ? leaveVoiceRoomsForTimeout(sock) : undefined)
					.catch((error) => console.warn('[Socket] Failed to leave voice after a timeout:', error));
				return;
			}
			// The shell tells the person; this module raises no toasts.
			const channelId = roomLeftByModerator(payload);
			if (channelId && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(VOICE_REMOVED_EVENT, { detail: { channelId } }));
			void import('./calling').then(({ handleForcedVoiceLeave }) =>
				currentConnection() ? handleForcedVoiceLeave(sock, payload.channelId!) : undefined
			).catch((error) => console.warn('[Socket] Failed to handle voice kick:', error));
		});

		on('breakout-rooms-created', (payload: {
			parentChannelId?: string;
			rooms?: Array<{ id?: string; name?: string; parentChannelId?: string; breakoutIndex?: number }>;
		}) => {
			channels.update((list) => upsertBreakoutRooms(list, payload));
		});

		on('breakout-rooms-closed', (payload: { rooms?: Array<{ id?: string }> }) => {
			channels.update((list) => removeBreakoutRooms(list, payload?.rooms));
		});

		on('voice-channel-joined', (payload: { channelId?: string; user?: any }) => {
			if (!payload?.channelId || !payload.user?.userId) return;
			_updateVoiceChannelMember(payload.channelId, payload.user.userId, payload.user);
			// Phase 2: attributed join sound + session roster update, but only
			// for channels WE are connected to (silent for everyone else). Not worth
			// loading the calling code for, least of all while the app itself still loads.
			if (callsLoaded()) void import('./calling').then((m) => {
				m.handleVoiceParticipantJoined(payload.user.userId, payload.user.username, payload.channelId);
			}).catch(() => undefined);
		});

		on('voice-channel-error', (payload: { channelId?: string; error?: string }) => {
			if (!payload?.channelId || !payload.error) return;
			console.warn('[voice-channel-error]', payload.channelId, payload.error);
		});

		on('voice-user-muted', (payload: { channelId?: string; userId?: string }) => {
			if (!payload?.channelId || !payload.userId) return;
			_updateVoiceChannelMember(payload.channelId, payload.userId, { isMuted: true });
		});

		on('voice-user-deafened', (payload: { channelId?: string; userId?: string }) => {
			if (!payload?.channelId || !payload.userId) return;
			_updateVoiceChannelMember(payload.channelId, payload.userId, { isDeafened: true });
		});

		on('voice-user-undeafened', (payload: { channelId?: string; userId?: string }) => {
			if (!payload?.channelId || !payload.userId) return;
			_updateVoiceChannelMember(payload.channelId, payload.userId, { isDeafened: false });
		});

		on('voice-transmit-mode-updated', (payload: { userId?: string; mode?: 'primary' | 'all-listening' }) => {
			if (!payload?.userId || !payload.mode) return;
			const mode = payload.mode;
			voiceChannelMembers.update((byChannel) => {
				const next = { ...byChannel };
				for (const [channelId, members] of Object.entries(next)) {
					next[channelId] = members.map((member) =>
						member.userId === payload.userId ? { ...member, transmitMode: mode } : member
					);
				}
				return next;
			});
		});

		on('screen-share-targets', (payload: { channelId?: string; requestId?: string; targets?: Array<{ userId?: string }> }) => {
			if (!payload.requestId) return; // uncorrelated replies cannot revive another share
			const access = payload.channelId ? captureGroupAccess(payload.channelId) : () => true;
			void import('./calling').then(({ createScreenShareOffer, screenShareTargetsCurrent }) => {
				if (!currentConnection() || !access() || !screenShareTargetsCurrent(payload.requestId)) return;
				for (const target of payload.targets ?? []) {
					if (target.userId) void createScreenShareOffer(sock, target.userId, payload.requestId);
				}
			}).catch((error) => console.warn('[Socket] Failed to create screen share offers:', error));
		});

		on('screen-share-error', (payload: { requestId?: string }) => {
			if (!payload.requestId) return;
			void import('./calling').then(({ rejectScreenShare }) => {
				if (currentConnection()) rejectScreenShare(payload.requestId!);
			}).catch((error) => console.warn('[Socket] Failed to stop refused share:', error));
		});

		on('screen-share-started', (payload: { senderId?: string; userId?: string; username?: string; channelId?: string }) => {
			const sharerId = payload.senderId || payload.userId;
			if (!sharerId) return;
			const access = payload.channelId ? captureGroupAccess(payload.channelId) : () => true;
			void import('./calling').then(({ presentRemoteScreenShare, captureIncomingMediaScope }) => {
				if (currentConnection() && access() && captureIncomingMediaScope(payload.channelId || undefined, sharerId)?.current()) {
					presentRemoteScreenShare(sharerId, payload.username);
				}
			}).catch((error) => console.warn('[Socket] Failed to present remote screen share:', error));
		});

		on('screen-share-stopped', (payload: { senderId?: string; userId?: string; channelId?: string; requestId?: string }) => {
			const userId = payload.senderId || payload.userId;
			if (!userId) return;
			const access = payload.channelId ? captureGroupAccess(payload.channelId) : () => true;
			void import('./calling').then(({ removeScreenShare, captureIncomingMediaScope }) => {
				if (currentConnection() && access() && captureIncomingMediaScope(payload.channelId || undefined, userId)?.current()) {
					removeScreenShare(userId, payload.channelId || undefined, payload.requestId || undefined);
				}
			}).catch((error) => console.warn('[Socket] Failed to remove screen share:', error));
		});
		// Recording transparency (round 5): the server relays per-recorder
		// deltas — feed them to the presence stores that drive REC badges.
		on('call-recording-presence-changed', (payload: {
			active?: boolean;
			scope?: string;
			channelIds?: string[];
			recorder?: { userId?: string; username?: string; profilePicture?: string };
		}, isUp?: (up: boolean) => void) => {
			if (typeof payload?.active !== 'boolean') return;
			if (!payload.recorder?.userId) return;
			const scope = payload.scope;
			if (scope !== 'direct' && scope !== 'group' && scope !== 'channel') return;
			applyRemoteRecordingPresence({
				active: payload.active,
				scope,
				channelIds: payload.channelIds ?? [],
				recorder: payload.recorder
			});
			// Nobody records before every page in the call has said this.
			if (isUp) void whenSignIsHere().then(tick).then(() => isUp(true));
		});
		on('call-recording-recorders', (payload: { channelId?: string; recorders?: string[] }) => {
			if (payload?.channelId && Array.isArray(payload.recorders)) keepRecorders(payload.channelId, payload.recorders);
		});

		on('webrtc-offer', (payload: { channelId?: string; requestId?: string; senderId?: string; username?: string; offer?: RTCSessionDescriptionInit }) => {
			if (!payload?.senderId || !payload.offer) return;
			const access = payload.channelId ? captureGroupAccess(payload.channelId) : () => true;
			void import('./calling').then(({ handleScreenShareOffer }) =>
				currentConnection() && access() ? handleScreenShareOffer(sock, payload.senderId!, payload.username || 'Screen Share', payload.offer!, payload.channelId || undefined, payload.requestId || undefined) : undefined
			).catch((error) => console.warn('[Socket] Failed to handle screen share offer:', error));
		});

		on('webrtc-answer', (payload: { channelId?: string; requestId?: string; senderId?: string; answer?: RTCSessionDescriptionInit }) => {
			if (!payload?.senderId || !payload.answer) return;
			const access = payload.channelId ? captureGroupAccess(payload.channelId) : () => true;
			void import('./calling').then(({ handleScreenShareAnswer }) =>
				currentConnection() && access() ? handleScreenShareAnswer(payload.senderId!, payload.answer!, payload.channelId || undefined, payload.requestId || undefined) : undefined
			).catch((error) => console.warn('[Socket] Failed to handle screen share answer:', error));
		});

		on('webrtc-ice-candidate', (payload: { channelId?: string; requestId?: string; senderId?: string; candidate?: RTCIceCandidateInit }) => {
			if (!payload?.senderId || !payload.candidate) return;
			const access = payload.channelId ? captureGroupAccess(payload.channelId) : () => true;
			void import('./calling').then(({ handleScreenShareIceCandidate }) =>
				currentConnection() && access() ? handleScreenShareIceCandidate(payload.senderId!, payload.candidate!, payload.channelId || undefined, payload.requestId || undefined) : undefined
			).catch((error) => console.warn('[Socket] Failed to handle screen share ICE candidate:', error));
		});

		// =====================================================================
		// P2P / DM / Group call signaling
		// =====================================================================
		on('call-incoming', (payload: Ring) => {
			if (!payload?.userId) return;
			// The same call said once more is not a second one.
			const ringing = get(incomingCall);
			if ((ringing && !sameCall(ringing, payload)) || get(outgoingCall) || get(activeCallSessionId)) {
				sock.emit('call-reject', { callerId: payload.userId, channelId: payload.channelId, ringId: payload.ringId, reason: 'busy' });
				return;
			}
			startRinging(payload);
		});

		on('call-ringing', (payload: { targetUserId?: string; requestId?: string }) => {
			if (!payload?.targetUserId) return;
			void import('./calling').then(({ markDirectCallRinging }) =>
				markDirectCallRinging(payload.targetUserId!, payload.requestId)
			).catch((error) => console.warn('[Socket] Failed to update call status:', error));
		});

		on('call-accepted', (payload: { userId?: string; username?: string; isVideoCall?: boolean; route?: unknown; fallback?: unknown }) => {
			if (!payload?.userId) return;
			const pending = get(outgoingCall);
			const targetId = pending?.targetUserId || payload.userId;
			// The answering app returns the route plan both sides follow. No plan
			// means an older app or server: connect the way calls did before.
			const plan = pending?.scope === 'direct' ? parseDirectRoutePlan(payload.route, payload.fallback) : null;
			const planUsable = !plan || (!!pending?.routes && planWithinOffer(plan, pending.routes));
			void import('./calling').then(async ({ beginEstablishedDirectCall, createCallOffer, handleDirectCallFailure }) => {
				if (!planUsable) {
					// A plan outside what this app offered would break its own setting.
					if (sock.connected) sock.emit('call-end', { participants: [targetId] });
					handleDirectCallFailure(targetId, 'error', 'Could not agree on a call route. Try the call again.');
					return;
				}
				if (!beginEstablishedDirectCall()) return;
				try {
					await createCallOffer(
						sock,
						targetId,
						payload.username || 'User',
						pending?.channelId ? { channelId: pending.channelId } : plan ? { plan } : {}
						);
				} catch (error) {
					// The call ended meanwhile, and perhaps another one has begun: nothing to end here.
					if (error instanceof DOMException && error.name === 'AbortError' && sock.connected) return;
					// Admission already linked both accounts. Tell the other side when
					// our media setup fails so it does not wait in a silent call.
					const working = sock.connected ? sock : this.socketInstance; // the app may have reconnected meanwhile
					if (working?.connected) working.emit('call-end', { participants: [targetId] });
					handleDirectCallFailure(targetId, 'error', 'Could not connect the call. Check your connection and try again.');
					throw error;
				}
			}).catch((error) => console.warn('[Socket] Failed to create call offer:', error));
		});

		on('call-offer', (payload: { offer?: RTCSessionDescriptionInit; senderId?: string; username?: string; channelId?: string }) => {
			if (!payload?.senderId || !payload.offer) return;
			const hasAccess = payload.channelId ? captureGroupAccess(payload.channelId) : () => true;
			void import('./calling').then(({ handleCallOffer }) =>
				currentConnection() && hasAccess() ? handleCallOffer(sock, payload.senderId!, payload.username || 'User', payload.offer!, payload.channelId) : undefined
			).catch((error) => console.warn('[Socket] Failed to handle call offer:', error));
		});

		on('call-answer-sdp', (payload: { channelId?: string; requestId?: string; answer?: RTCSessionDescriptionInit; senderId?: string }) => {
			if (!payload?.senderId || !payload.answer) return;
			const access = payload.channelId ? captureGroupAccess(payload.channelId) : () => true;
			void import('./calling').then(({ handleCallAnswer }) =>
				currentConnection() && access() ? handleCallAnswer(payload.senderId!, payload.answer!, payload.channelId || undefined) : undefined
			).catch((error) => console.warn('[Socket] Failed to handle call answer:', error));
		});

		on('call-ice-candidate', (payload: { channelId?: string; requestId?: string; candidate?: RTCIceCandidateInit; senderId?: string }) => {
			if (!payload?.senderId || !payload.candidate) return;
			const access = payload.channelId ? captureGroupAccess(payload.channelId) : () => true;
			void import('./calling').then(({ handleCallIceCandidate }) =>
				currentConnection() && access() ? handleCallIceCandidate(payload.senderId!, payload.candidate!, payload.channelId || undefined) : undefined
			).catch((error) => console.warn('[Socket] Failed to handle call ICE candidate:', error));
		});

		// The other side of a direct call left the agreed route (direct could
		// not connect); follow it so both ends use the same one.
		on('call-route-change', (payload: { senderId?: string; route?: unknown }) => {
			if (!payload?.senderId) return;
			void import('./calling').then(({ handleDirectRouteChange }) =>
				currentConnection() ? handleDirectRouteChange(payload.senderId!, payload.route) : undefined
			).catch((error) => console.warn('[Socket] Failed to handle call route change:', error));
		});

		on('call-ended', (payload: { userId?: string }) => {
			const userId = payload?.userId;
			if (userId) void import('./calling').then(({ handleRemoteDirectCallEnded }) => handleRemoteDirectCallEnded(userId))
				.catch((error) => console.warn('[Socket] Failed to handle call ended:', error));
		});

		on('call-cancelled', (payload: { userId?: string; callerId?: string; channelId?: string }) => {
			const id = payload?.callerId || payload?.userId || '';
			void import('./calling').then(({ handleIncomingCallCancelled }) => currentConnection() && handleIncomingCallCancelled(id, payload.channelId))
				.catch((error) => console.warn('[Socket] Failed to handle call cancelled:', error));
		});

		on('call-rejected', (payload: { userId?: string; callerId?: string; reason?: string }) => {
			const id = payload?.callerId || payload?.userId || '';
			const failed = payload?.reason === 'busy' || payload?.reason === 'could_not_answer' || payload?.reason === 'route_mismatch';
			void import('./calling').then(({ handleDirectCallFailure, DIRECT_ROUTE_MISMATCH_NOTICE }) =>
				handleDirectCallFailure(id, failed ? 'error' : 'declined',
					payload?.reason === 'busy' ? 'They are already in another call.'
						: payload?.reason === 'route_mismatch' ? DIRECT_ROUTE_MISMATCH_NOTICE
						: 'They could not answer the call.')
			)
				.catch((error) => console.warn('[Socket] Failed to handle call rejected:', error));
		});

		on('call-error', (payload: { code?: string; message?: string; targetUserId?: string }) => {
			console.warn('[Socket] call-error:', payload?.code, payload?.message);
			if (payload?.targetUserId) {
				void import('./calling').then(({ handleDirectCallFailure }) =>
					handleDirectCallFailure(payload.targetUserId!, 'error', payload.message)
				)
					.catch((error) => console.warn('[Socket] Failed to handle call error:', error));
			}
		});

		on('group-call-participant-joined', (payload: { channelId?: string; channelName?: string; userId?: string; username?: string; stableUserId?: string }) => {
			if (!payload?.channelId || !payload?.userId) return;
			const hasAccess = captureGroupAccess(payload.channelId);
			void import('./calling').then(({ handleGroupCallParticipantJoined }) =>
				currentConnection() && hasAccess() ? handleGroupCallParticipantJoined(sock, {
					channelId: payload.channelId!,
					channelName: payload.channelName,
					userId: payload.userId!,
					username: payload.username || 'User',
					stableUserId: payload.stableUserId
				}) : undefined
			).catch((error) => console.warn('[Socket] Failed to handle group participant joined:', error));
		});

		on('group-call-participant-left', (payload: { channelId?: string; userId?: string; stableUserId?: string }) => {
			if (!payload?.channelId || !payload?.userId) return;
			const hasAccess = captureGroupAccess(payload.channelId);
			void import('./calling').then(({ handleGroupCallParticipantLeft }) =>
				currentConnection() && hasAccess() ? handleGroupCallParticipantLeft({ channelId: payload.channelId!, userId: payload.stableUserId || payload.userId! }) : undefined
			).catch((error) => console.warn('[Socket] Failed to handle group participant left:', error));
		});

		on('group-call-invite-cleared', (payload: { channelId?: string; stableUserId?: string }) => {
			if (!payload?.channelId || !payload?.stableUserId) return;
			const hasAccess = captureGroupAccess(payload.channelId);
			void import('./calling').then(({ handleGroupCallInviteCleared }) =>
				currentConnection() && hasAccess() ? handleGroupCallInviteCleared({ channelId: payload.channelId!, stableUserId: payload.stableUserId! }) : undefined
			).catch((error) => console.warn('[Socket] Failed to handle group invite cleared:', error));
		});

		on('p2p-offer', (payload: {
			transferId?: string;
			senderId?: string;
			senderUsername?: string;
			offer?: RTCSessionDescriptionInit;
			fileName?: string;
			fileSize?: number;
		}) => {
			if (!payload?.transferId || !payload.senderId || !payload.offer) return;
			void import('./p2pFileTransfer').then(({ handleP2PIncomingOffer }) =>
				currentConnection() ? handleP2PIncomingOffer({
					transferId: payload.transferId!,
					senderId: payload.senderId!,
					senderUsername: payload.senderUsername || 'User',
					offer: payload.offer!,
					fileName: payload.fileName || '',
					fileSize: payload.fileSize || 0
				}) : undefined
			).catch((error) => console.warn('[Socket] Failed to handle P2P offer:', error));
		});

		on('p2p-error', (payload: { transferId?: string }) => {
			if (!payload?.transferId) return;
			void import('./p2pFileTransfer').then(({ handleP2PRefused }) =>
				currentConnection() ? handleP2PRefused({ transferId: payload.transferId! }) : undefined
			).catch((error) => console.warn('[Socket] Failed to handle P2P refusal:', error));
		});

		on('p2p-answer', (payload: { transferId?: string; senderId?: string; answer?: RTCSessionDescriptionInit }) => {
			if (!payload?.transferId || !payload.senderId || !payload.answer) return;
			void import('./p2pFileTransfer').then(({ handleP2PAnswer }) =>
				currentConnection() ? handleP2PAnswer({
					transferId: payload.transferId!,
					senderId: payload.senderId!,
					answer: payload.answer!
				}) : undefined
			).catch((error) => console.warn('[Socket] Failed to handle P2P answer:', error));
		});

		on('p2p-ice-candidate', (payload: { transferId?: string; senderId?: string; candidate?: RTCIceCandidateInit }) => {
			if (!payload?.transferId || !payload.senderId || !payload.candidate) return;
			void import('./p2pFileTransfer').then(({ handleP2PIceCandidate }) =>
				currentConnection() ? handleP2PIceCandidate({
					transferId: payload.transferId!,
					senderId: payload.senderId!,
					candidate: payload.candidate!
				}) : undefined
			).catch((error) => console.warn('[Socket] Failed to handle P2P ICE candidate:', error));
		});

		on('voice-channel-user-joined', (payload: { channelId?: string; userId?: string; socketId?: string; username?: string; profilePicture?: string }) => {
			if (!payload?.channelId || !payload.userId) return;
			_updateVoiceChannelMember(payload.channelId, payload.userId, {
				userId: payload.userId,
				socketId: payload.socketId,
				username: payload.username || '',
				profilePicture: payload.profilePicture
				// Whether the mic is on came just before, with 'voice-channel-joined': a mute by staff stays shown.
			});
		});

		// The server also says 'voice-channel-left' right before this one, but not which connection of theirs has left.
		on('voice-channel-user-left', (payload: { channelId?: string; userId?: string; socketId?: string }) => {
			if (!payload?.channelId || !payload.userId) return;
			const gone = _removeVoiceChannelMember(payload.channelId, payload.userId, payload.socketId);
			// Phase 2: attributed leave sound for channels we are connected to.
			if (callsLoaded()) void import('./calling').then((m) => {
				m.handleVoiceParticipantLeft(payload.userId, payload.channelId, gone ? undefined : payload.socketId);
			}).catch(() => undefined);
		});

		on('role-definitions-updated', (payload: { roles?: any[] }) => {
			_setRoleDefinitions(Array.isArray(payload?.roles) ? payload.roles : []);
		});

		on('badge-catalog', (payload: { catalog?: unknown } | unknown[]) => {
			const list = Array.isArray(payload) ? payload : (payload as any)?.catalog;
			if (Array.isArray(list)) _setBadgeCatalog(list as any);
		});

		on(
			'user-badges-updated',
			(payload: { dbUserId?: number; badges?: any[] } & { userId?: string }) => {
				if (!payload || typeof payload.dbUserId !== 'number') return;
				_setUserBadges(payload.dbUserId, Array.isArray(payload.badges) ? payload.badges : []);
			}
		);
	}
}

function normalizeUserList(value: unknown): User[] {
	if (Array.isArray(value)) return value as User[];
	if (value && typeof value === 'object') return Object.values(value as Record<string, User>);
	return [];
}

function upsertUser(store: typeof users, user: User): void {
	store.update((current) => {
		const existingIndex = current.findIndex((candidate) => candidate.id === user.id);
		if (existingIndex === -1) return [...current, user];
		return current.map((candidate, index) => index === existingIndex ? { ...candidate, ...user, nameOnly: undefined } : candidate);
	});
	}
