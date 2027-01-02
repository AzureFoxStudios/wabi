<script lang="ts">
	import { plainUploadUrl, smallUrl } from '$lib/fileLinks/uploadLinks';
	import { watchStickerSound } from '$lib/stickers/preferences';
	import { afterUpdate, beforeUpdate, onMount, onDestroy, createEventDispatcher } from 'svelte';
	import { get } from 'svelte/store';
	import { browser } from '$app/environment';
	import type { Message, User, Emoji, Channel, FileAttachment } from '$lib/socket';
	import { NO_ROOM_YET } from '$lib/channelStore';
	import { isUnsentRow } from '$lib/messageStore';
	import { users, currentUser, currentChannel, editMessage, deleteMessage, togglePinMessage, addReaction, removeReaction, emojis, channels, loadOlderHistory, loadLatestHistory, retryHistory, showMessage, channelHasNewerHistory, channelHistoryFailed, channelMissedMessages, channelHistoryLoading, channelHasMoreHistory, roleDefinitions, serverMembers } from '$lib/socket';
	import { deletionModeChannel, userHasModeratorTools } from '$lib/moderationDeleteMode';
	import { voiceMemberRole, voiceModeratorOutranks } from '$lib/voiceModerationRank';
	import { canPinIn } from '$lib/messagePinAccess';
	import { canLinkRolesToReactions, canReactToMessages } from '$lib/messagePermissions';
	import { refusedEdits } from '$lib/messageEdits';
	import { isLiveRoom } from '$lib/channelTypes';
	import { staffPeerActions } from '$lib/staffPeerActions';
	import MessageItem from './MessageItem.svelte';
	import { announcementMenuLimits } from './chat/composerPrivacy';
	import MessageListOverlays from './message/MessageListOverlays.svelte';
	import { askChoice, askText } from '$lib/ask';
	import LorePromoteModal from './lore/LorePromoteModal.svelte';
	import { hasAddonCapability } from '$lib/addonInventory';
	import { fetchPromotesForMessage } from '$lib/lorePromoteCache';
	import { loreControls, type MyLoreAccess } from '$lib/lore/loreAccess';
	import { myLoreAccess } from '$lib/lore/myLoreAccess';
	import { isGuestAccount } from '$lib/guestAccount';
	import {
		addMessageAttachmentsToAlbum,
		countMessageAttachments,
		getMessageAttachmentActionItems,
		selectAttachmentActionItems,
		type MessageAttachmentActionItem
	} from './message/messageAttachmentActions';
	import {
		extractUrls,
		getFileIcon,
		getMediaType,
		isAudio,
		isBlendFile,
		isImage,
		isMediaUrl,
		isModelFile,
		isVideo,
		isYouTubeUrl,
		isZipFile
	} from './message/messageMediaUtils';
	import {
		getTranslatorSettingsResolved,
		requestTranslationDetailed,
		type TranslatorSettings
	} from './message/messageTranslator';
	import ZipPreviewPanel from './ZipPreviewPanel.svelte';
	import YouTubeWatchEmbed from './plugins/YouTubeWatchEmbed.svelte';
	import SpotifyControlsEmbed from './plugins/SpotifyControlsEmbed.svelte';
	import type { BlendImportSettingsPayload } from './plugins/BlendImportSettingsModal.svelte';
	import { parseMessage } from '$lib/markdown';
	import {
		getStoredAccessibilitySettings,
		type DeletionCountdownMode
	} from '$lib/accessibility';
	import '$lib/prism-theme.css';
	import { spoilerKeepsClick } from './message/spoilerClick';
	import { longpress } from '$lib/actions/longpress';
	import { activeServerUrl, getServerUrl } from '$lib/serverUrl';
	import { resolveAttachmentUrl } from '$lib/privacy/remoteMedia';
	import { downloadWithBoosters } from '$lib/volunteerBoosters';
		import { MODEL_VIEWPORT_ADDON_ID, openModelViewport } from '$lib/modelViewportTab';
	import { mobileTabQueue } from '$lib/mobileTabQueue';
	import { layoutStore } from '$lib/layoutStore';
	import { isMobile } from '$lib/layoutStoreStates';
	import { showToast } from '$lib/toast';
	import { confirmAction } from '$lib/confirm';
	import { _, currentLocale } from '$lib/i18n';
	import { createMessageRowKeys } from '$lib/messageRowKeys';
	import { isNearMessageBottom } from '$lib/messageViewport';
	import { computeStreamMarks, type StreamMark } from './message/streamMarks';
	import StreamEntries from '$lib/projectNews/StreamEntries.svelte';
	import { NO_CARDS, type ProjectCardsState } from '$lib/projectCards';
	import { NO_NEWS, type ProjectNews } from '$lib/projectNews/news';
	import { placeEntries, splitAtDay } from '$lib/projectNews/place';
	import Icon from './ui/Icon.svelte';
	import { addMediaAlbumItem, createMediaAlbum, listMediaAlbums, type MediaAlbumScopeType } from '$lib/api';
	import { retentionClockShouldTick } from '$lib/messageRetentionClock';
	import { messageDeadlineFromTimeline, parseRetentionTimeline, type RetentionEpoch } from '$lib/messageRetentionTimeline';
	import {
		applyChatFilter,
		chatFilterStore,
		customQuoteSettingsStore,
		formatCustomQuote,
		type ChatFilterResult
	} from '$lib/chatEnhancements';
	import { filterOutgoing } from '$lib/outgoingFilter';
	import { gifCaptionerSettingsStore } from '$lib/gifCaptionerSettings';
	import { quickReactionSettingsStore } from '$lib/quickReactions';
	import { recordQuickReactionTelemetry } from '$lib/quickReactionTelemetry';
	import { buildReverseImageSearchUrl, getReverseImageSearchProvider } from '$lib/imageUtilities';
	import { localNicknamesStore, getUserIdentityKey } from '$lib/localNicknames';
	import { isSpotifyUrl } from '$lib/spotifyControls';
	import { animationPassStore, type AnimationPassPreset } from '$lib/animationPass';
	import { getAuthToken as getSessionAuthToken } from '$lib/authSession';
	import { addAttachmentsToGallery, galleryAttachmentItems, galleryFileFrom } from '$lib/galleryFromMessage';
	import { uploadAlbumFile } from './media-albums/mediaAlbumUpload';
	import { privateMediaToGallery } from '$lib/privacy/privateMediaToGallery';
	import AddToGalleryDialog from './AddToGalleryDialog.svelte';
	import ReactionRolesDialog from './ReactionRolesDialog.svelte';
	import { decryptAttachmentBlob } from '$lib/e2ee';
	import { isE2eeEnvelopeText } from '$lib/e2eeEnvelope';
	import { confirmAlbumsAgreed, e2eeStatusRevision, ensureE2eeStatus, roomAlbumsAgreed, roomContentKeepReason } from '$lib/dm/dmE2eeState';
	import { albumsHint, keepReasonFor, mayTranslate } from '$lib/privacy/contentEgress';
	import {
		serverReadableActionBlock,
		shouldFetchPromotes,
		translationRoomKey,
		type ServerReadableAction
	} from './message/messageListGuards';
	import {
		displayEnhancementSettingsStore,
		formatTimestampForDisplay,
		isRenderableMessage,
		type RevealAllSpoilersMinRole
	} from '$lib/displayEnhancements';
	import {
		getPersonalPinsForChannel,
		personalPinsStore,
		togglePersonalPin
	} from '$lib/personalPins';
	import {
		loadPlaceRegistry
	} from '$lib/placeRegistry';
	import { messageLink } from '$lib/messageLinks';
	import { loadNewerHistory } from '$lib/messagePagination';
	import { latestStored, WINDOW_ROWS, WINDOW_SLACK } from '$lib/historyWindow';
	import { navigateToRef, type NavRef } from '$lib/navigateToRef';
	import { openFullMapTab, openMapPanel, openPreferredMapSurface } from '$lib/mapWorkspace';
	import { openMediaAlbumsSurface } from '$lib/mediaAlbumsWorkspace';
	export let messages: Message[];
	export let channelId: string | null = null;
	export let messageDomScope = '';
	/** Whose rows these are, when the host reads back page by page (historyView.ts); empty for a room without pages. */
	export let historyKey = '';
	/** While searching: show a result among the messages it stands in. */
	export let onShowResult: ((messageId: string) => void) | null = null;
	export let onReply: (message: Message) => void = () => {};
	export let onQuickMention: (message: Message) => void = () => {};
	export let firstUnreadMessageId: string | null = null;
	/** Cards of the project this conversation belongs to; drawn between the messages, never as messages. */
	export let projectCards: ProjectCardsState = NO_CARDS;
	export let projectNews: ProjectNews = NO_NEWS;
	const dispatch = createEventDispatcher();
	const MESSAGE_RENDER_BATCH = 120;
	const MESSAGE_ANIMATION_BURST_WINDOW_MS = 600;
	const MESSAGE_ANIMATION_BURST_THRESHOLD = 3;
	const MESSAGE_ANIMATION_BURST_COOLDOWN_MS = 900;
	const REVEAL_ROLE_PRIORITY: Record<RevealAllSpoilersMinRole, number> = {
		guest: 0,
		member: 1,
		mod: 2,
		admin: 3,
		owner: 4
	};
	const fallbackRoleLabels: Record<string, string> = {
		owner: $_('server_policy.role_owner'),
		admin: $_('settings.tabs.admin'),
		mod: $_('server_policy.role_moderator'),
		member: $_('upop.role_member'),
		guest: $_('login.tabs.guest')
	};

	$: activeChannelId = channelId || $currentChannel || '';
	$: activeMessageChannel = $channels.find((channel) => channel.id === activeChannelId) || null;
	$: activeChannelIsPrivateConversation =
		activeMessageChannel?.type === 'dm' ||
		activeMessageChannel?.type === 'group' ||
		activeChannelId.startsWith('dm-') ||
		activeChannelId.startsWith('dm_') ||
		activeChannelId.startsWith('group-');
	// Kept content (privacy/contentEgress.ts): the room's reason comes from the one shared
	// derivation (dmE2eeState.roomContentKeepReason); each message's own flag is added per action.
	$: roomKeep = roomContentKeepReason(activeChannelId, activeMessageChannel?.type ?? null, $e2eeStatusRevision);
	$: if (browser && activeChannelIsPrivateConversation && activeChannelId) ensureE2eeStatus(activeChannelId);
	$: roomAlbumsOpen = roomAlbumsAgreed(activeChannelId, $e2eeStatusRevision);
	$: contextMenuKeepReason = contextMenuMessage ? keepReasonFor(contextMenuMessage, roomKeep) : null;

	/** Show why an action is off for this message and return true, or return false to go ahead. */
	function blockedForServerReadable(action: ServerReadableAction, message: Message | null | undefined): boolean {
		const hint = serverReadableActionBlock(action, message, roomKeep);
		if (hint) showToast(hint, 'info');
		return hint !== null;
	}
	let messageRenderLimit = MESSAGE_RENDER_BATCH;
	let lastChannelForRenderWindow: string | null = null;
	let lastObservedMessageCount = 0;
	let lastObservedLastMessageId: string | null = null;
	let burstArrivalTimestamps: number[] = [];
	let burstAnimationSuppressed = false;
	let burstAnimationResetHandle: number | null = null;
	let userBySocketId = new Map<string, User>();
	let userByDbId = new Map<number, User>();
	let userByUsername = new Map<string, User>();
	let userByMentionValue = new Map<string, User>();
	let messageById = new Map<string, Message>();
	let ownIdentityIds = new Set<string>();
	let incomingFilterCache = new Map<string, ChatFilterResult>();
	// User popout state
	let showUserPopout = false;
	let popoutUser: User | null = null;
	let popoutAnchorElement: HTMLElement | null = null;
	let popoutIsOwnProfile = false;
	// Context menu state
	let contextMenuVisible = false;
	let contextMenuX = 0;
	let contextMenuY = 0;
	let contextMenuMessage: Message | null = null;
	let deletionModeEnabled = false;
	let deletionModeDeletingIds = new Set<string>();
	type AlbumAnnouncementMeta = { name: string; kind: 'opened' | 'shared' };
	let albumAnnouncementUploadInput: HTMLInputElement | null = null;
	let pendingAlbumUploadMeta: AlbumAnnouncementMeta | null = null;
	let pendingAlbumUploadMessage: Message | null = null;
	let albumAnnouncementUploadName: string | null = null;
	let recentAlbumAnnouncementUploadCounts = new Map<string, number>();
	let translatedMessages: Record<string, string> = {};
	// Local view state only: detected source language and manual-translation errors per message.
	let translationSourceLangs: Record<string, string> = {};
	let translationErrors: Record<string, string> = {};
	let translatingMessageIds = new Set<string>();
	// Edit mode state
	let editingMessageId: string | null = null;
	let editText = '';
	// Delete confirmation state
	let showDeleteConfirm = false;
	let messageToDelete: Message | null = null;
	let showBlendImportSettings = false;
	let blendImportSourcePath = '';
	let blendImportFileName = '';
	let blendImportSubmitting = false;
	let EmojiPickerComponent: typeof import('./EmojiPicker.svelte').default | null = null;
	let UserPopoutComponent: typeof import('./UserPopout.svelte').default | null = null;
	let LinkPreviewComponent: typeof import('./LinkPreview.svelte').default | null = null;
	let BlendImportSettingsModalComponent: typeof import('./plugins/BlendImportSettingsModal.svelte').default | null = null;
	let emojiPickerLoadPromise: Promise<void> | null = null;
	let userPopoutLoadPromise: Promise<void> | null = null;
	let linkPreviewLoadPromise: Promise<void> | null = null;
	let blendImportModalLoadPromise: Promise<void> | null = null;
	$: messageAnimation = (() => {
		const baseDuration = $animationPassStore.level === 'full' ? 260 : 190;
		const baseDistance = $animationPassStore.level === 'full' ? 20 : 14;
		return {
			enabled: $animationPassStore.enabled,
			preset: $animationPassStore.preset,
			duration: Math.max(0, Math.round(baseDuration * $animationPassStore.durationMultiplier)),
			distance: Math.max(0, Math.round(baseDistance * $animationPassStore.durationMultiplier))
		};
	})();
	$: gifCaptionStyleClass = (() => {
		const style = $gifCaptionerSettingsStore.captionStyle;
		if (style === 'accent') return 'style-accent';
		if (style === 'card') return 'style-card';
		return 'style-plain';
	})();

	function clearBurstAnimationReset(): void {
		if (burstAnimationResetHandle !== null) {
			window.clearTimeout(burstAnimationResetHandle);
			burstAnimationResetHandle = null;
		}
	}

	function scheduleBurstAnimationReset(): void {
		clearBurstAnimationReset();
		burstAnimationResetHandle = window.setTimeout(() => {
			burstAnimationSuppressed = false;
			burstAnimationResetHandle = null;
		}, MESSAGE_ANIMATION_BURST_COOLDOWN_MS);
	}

	function recordMessageBurst(additions: number): void {
		if (typeof window === 'undefined' || additions <= 0) return;
		const now = Date.now();
		for (let index = 0; index < additions; index += 1) {
			burstArrivalTimestamps.push(now);
		}
		burstArrivalTimestamps = burstArrivalTimestamps.filter(
			(timestamp) => now - timestamp <= MESSAGE_ANIMATION_BURST_WINDOW_MS
		);
		if (burstArrivalTimestamps.length >= MESSAGE_ANIMATION_BURST_THRESHOLD) {
			burstAnimationSuppressed = true;
			scheduleBurstAnimationReset();
		}
	}

	function ensureEmojiPickerLoaded(): void {
		if (EmojiPickerComponent || emojiPickerLoadPromise) return;
		emojiPickerLoadPromise = import('./EmojiPicker.svelte')
			.then((mod) => {
				EmojiPickerComponent = mod.default;
			})
			.catch((error) => console.error('Failed to load EmojiPicker:', error))
			.finally(() => {
				emojiPickerLoadPromise = null;
			});
	}

	function ensureUserPopoutLoaded(): void {
		if (UserPopoutComponent || userPopoutLoadPromise) return;
		userPopoutLoadPromise = import('./UserPopout.svelte')
			.then((mod) => {
				UserPopoutComponent = mod.default;
			})
			.catch((error) => console.error('Failed to load UserPopout:', error))
			.finally(() => {
				userPopoutLoadPromise = null;
			});
	}

	function ensureLinkPreviewLoaded(): void {
		if (LinkPreviewComponent || linkPreviewLoadPromise) return;
		linkPreviewLoadPromise = import('./LinkPreview.svelte')
			.then((mod) => {
				LinkPreviewComponent = mod.default;
			})
			.catch((error) => console.error('Failed to load LinkPreview:', error))
			.finally(() => {
				linkPreviewLoadPromise = null;
			});
	}

	function ensureBlendImportSettingsModalLoaded(): void {
		if (BlendImportSettingsModalComponent || blendImportModalLoadPromise) return;
		blendImportModalLoadPromise = import('./plugins/BlendImportSettingsModal.svelte')
			.then((mod) => {
				BlendImportSettingsModalComponent = mod.default;
			})
			.catch((error) => console.error('Failed to load BlendImportSettingsModal:', error))
			.finally(() => {
				blendImportModalLoadPromise = null;
			});
	}
	// Emoji reaction picker (wired via openReactionPicker / addReaction)
	let showReactionPicker = false;
	let reactionPickerX = 0;
	let reactionPickerY = 0;
	let reactionPickerMessageId: string | null = null;
	let reactionPickerChannelId: string | null = null;
	const MODEL_VIEWPORT_TAB_TOKEN = mobileTabQueue.toAddonTabId(MODEL_VIEWPORT_ADDON_ID);

	function closeReactionPicker() {
		showReactionPicker = false;
		reactionPickerMessageId = null;
		reactionPickerChannelId = null;
	}

	function formatTime(timestamp: number): string {
		const t = Number(timestamp);
		if (!Number.isFinite(t) || Number.isNaN(new Date(t).getTime())) return '—';
		return formatTimestampForDisplay(
			t,
			$displayEnhancementSettingsStore.timestampDisplayMode
		);
	}
	$: personalPinnedMessageIdSet = new Set(
		getPersonalPinsForChannel(activeChannelId, $personalPinsStore)
	);

	function formatTimeTooltip(timestamp: number): string {
		return new Date(timestamp).toLocaleString();
	}
	const DELETION_COUNTDOWN_VISIBILITY_WINDOW_MS = 60 * 60 * 1000;
	let nowMs = Date.now();
	// t_28bc75b1: memo for the render block — the deadline-filtered message
	// list and the earliest pending expiry, so per-second ticks skip the
	// filter when nothing has actually expired.
	let earliestPendingDeadline: number | null = null;
	let lastFilteredMessages: Message[] | null = null;
	let retentionEpochs: RetentionEpoch[] | null = null;
	let retentionRequestKey = '';
	let retentionRequestGeneration = 0;
	// The last timeline seen for each server, account, channel and policy. Switching channels used to blank every
	// countdown until the request came back (for good if it failed); now a channel you have seen keeps its timers
	// at once and is refreshed in the background. The key includes the policy, so a changed policy is never served stale.
	const retentionCache = new Map<string, RetentionEpoch[]>();
	let lastRenderRetentionEpochs: RetentionEpoch[] | null = null;
	let lastRenderChannelId = '';
	let deletionCountdownMode: DeletionCountdownMode = 'static';

	function formatDurationCompact(durationMs: number): string {
		const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
		if (totalSeconds < 60) return `${totalSeconds}${get(_)('msgl.unit_s')}`;
		const totalMinutes = Math.floor(totalSeconds / 60);
		if (totalMinutes < 60) return `${totalMinutes}${get(_)('msgl.unit_m')}`;
		const totalHours = Math.floor(totalMinutes / 60);
		if (totalHours < 24) {
			const minutes = totalMinutes % 60;
			return minutes > 0 ? `${totalHours}${get(_)('msgl.unit_h')} ${minutes}${get(_)('msgl.unit_m')}` : `${totalHours}${get(_)('msgl.unit_h')}`;
		}
		const days = Math.floor(totalHours / 24);
		const hours = totalHours % 24;
		return hours > 0 ? `${days}${get(_)('msgl.unit_d')} ${hours}${get(_)('msgl.unit_h')}` : `${days}${get(_)('msgl.unit_d')}`;
	}

	function getMessageDeletionDeadline(message: Message): number | null {
		if (typeof message.scheduledDeletionTime === 'number') {
			return message.scheduledDeletionTime;
		}
		return messageDeadlineFromTimeline(message.timestamp, retentionEpochs);
	}

	async function refreshRetentionEpochs(channel: string, key: string, generation: number): Promise<void> {
		const token = getSessionAuthToken();
		if (!token) return;
		try {
			const response = await fetch(`${getServerUrl()}/api/channels/${encodeURIComponent(channel)}/retention`, {
				headers: { Authorization: `Bearer ${token}` },
				credentials: 'include'
			});
			if (!response.ok) return;
			const epochs = parseRetentionTimeline(await response.json());
			if (epochs) {
				retentionCache.delete(key);
				retentionCache.set(key, epochs);
				if (retentionCache.size > 64) retentionCache.delete(retentionCache.keys().next().value as string);
			}
			if (key === retentionRequestKey && generation === retentionRequestGeneration) retentionEpochs = epochs;
		} catch {
			// Unknown policy: leave rows visible until an authoritative delete event.
		}
	}

	// Before the list of rooms arrives there is only the stand-in, which the server does not know.
	$: if (browser && activeChannelId && (activeMessageChannel || activeChannelId !== NO_ROOM_YET)) {
		const policyValue = activeMessageChannel?.autoDeleteAfter;
		const policyKey = policyValue === undefined ? 'unset' : policyValue === null ? 'forever' : String(policyValue);
		const key = `${$activeServerUrl}|${$currentUser?.dbUserId ?? $currentUser?.id ?? ''}|${activeChannelId}|${policyKey}`;
		if (key !== retentionRequestKey) {
			retentionRequestKey = key;
			retentionEpochs = retentionCache.get(key) ?? null;
			// Nothing said in a live room is kept, so there are no times to ask for.
			if (!isLiveRoom(activeMessageChannel)) void refreshRetentionEpochs(activeChannelId, key, ++retentionRequestGeneration);
		}
	}

	/**
	 * Wick clock. `nowMs` deliberately stays still until a deadline passes (re-rendering every row each second
	 * is wasteful), so the wick gets its own slow clock: it ticks about 150 times across the shortest lifetime on
	 * screen, clamped to 1s–60s, and not at all while the tab is hidden.
	 */
	let wickNow = Date.now();
	let wickTimer: ReturnType<typeof setTimeout> | undefined;
	function wickIntervalMs(): number {
		let shortest = Infinity;
		for (const message of messages) {
			const deadline = getMessageDeletionDeadline(message);
			if (deadline && deadline > message.timestamp) shortest = Math.min(shortest, deadline - message.timestamp);
		}
		return Number.isFinite(shortest) ? Math.min(60_000, Math.max(1_000, shortest / 150)) : 0;
	}
	function scheduleWickTick(): void {
		clearTimeout(wickTimer);
		const interval = wickIntervalMs();
		wickTimer = setTimeout(() => {
			if (interval > 0 && !document.hidden) wickNow = Date.now();
			scheduleWickTick();
		}, interval || 10_000);
	}

	/** Fraction of a message's retention life that remains (1 = just sent, 0 = about to go), or null when it is not timed. */
	function getMessageLife(message: Message, now: number): number | null {
		const deadline = getMessageDeletionDeadline(message);
		if (!deadline || deadline <= message.timestamp) return null;
		return Math.min(1, Math.max(0, (deadline - now) / (deadline - message.timestamp)));
	}

	function getMessageDeletionLabel(message: Message): string | null {
		if (deletionCountdownMode === 'off') return null;
		const deadline = getMessageDeletionDeadline(message);
		if (!deadline) return null;
		const remaining = deadline - nowMs;
		if (remaining > DELETION_COUNTDOWN_VISIBILITY_WINDOW_MS) return null;
		if (remaining <= 0) return get(_)('messages.deletion.deleting');
		if (deletionCountdownMode === 'static') {
			return get(_)('messages.deletion.retention_lifetime', {
				values: { duration: formatDurationCompact(Math.max(1_000, deadline - message.timestamp)) }
			});
		}
		return get(_)('messages.deletion.deletes_in', { values: { duration: formatDurationCompact(remaining) } });
	}

	function readDeletionCountdownModeFromDom(): DeletionCountdownMode {
		if (typeof document === 'undefined') return 'static';
		const attrValue = document.documentElement.getAttribute('data-deletion-countdown-mode');
		if (attrValue === 'off' || attrValue === 'live' || attrValue === 'static') return attrValue;
		return getStoredAccessibilitySettings().deletionCountdownMode;
	}

	$: {
		const nextBySocketId = new Map<string, User>();
		const nextByDbId = new Map<number, User>();
		const nextByUsername = new Map<string, User>();
		const nextByMentionValue = new Map<string, User>();
		for (const user of $users) {
			if (user.id) nextBySocketId.set(user.id, user);
			if (typeof user.dbUserId === 'number') nextByDbId.set(user.dbUserId, user);
			const usernameKey = user.username.trim().toLowerCase();
			if (usernameKey) {
				nextByUsername.set(usernameKey, user);
				nextByMentionValue.set(usernameKey, user);
			}
			const handleKey = user.handle?.trim().toLowerCase();
			if (handleKey) {
				nextByMentionValue.set(handleKey, user);
			}
		}
		userBySocketId = nextBySocketId;
		userByDbId = nextByDbId;
		userByUsername = nextByUsername;
		userByMentionValue = nextByMentionValue;
	}

	$: {
		// t_14d68056: messageById is a reply-lookup index only (used by
		// getReplyToMessage). Rebuild it from the *filtered render list* plus
		// the tail of `messages` instead of re-scanning the full history on
		// every mutation. Replies overwhelmingly target recently visible
		// messages; older targets fall back to a lazy per-id scan.
		const nextMessageById = new Map<string, Message>();
		for (const message of visibleMessages) {
			if (message.id) nextMessageById.set(message.id, message);
		}
		messageById = nextMessageById;
	}

	$: {
		const nextOwnIdentityIds = new Set<string>();
		if ($currentUser?.id) nextOwnIdentityIds.add($currentUser.id);
		if ($currentUser?.dbUserId) nextOwnIdentityIds.add(`user-${$currentUser.dbUserId}`);
		ownIdentityIds = nextOwnIdentityIds;
	}

	$: {
		$chatFilterStore;
		incomingFilterCache = new Map();
	}

	function getUserByUsername(username: string): User | undefined {
		const normalized = username.trim().toLowerCase();
		return userByUsername.get(normalized);
	}

	function getUserByIdentityId(userId: string | undefined): User | undefined {
		if (!userId) return undefined;
		if (userId.startsWith('user-')) {
			const dbUserId = Number(userId.substring(5));
			if (!Number.isNaN(dbUserId)) {
				const byDbId = userByDbId.get(dbUserId);
				if (byDbId) return byDbId;
			}
		}
		return userBySocketId.get(userId);
	}

	function getUserByMessageAuthor(message: Message): User | undefined {
		return getUserByIdentityId(message.userId) || getUserByUsername(message.user || '');
	}

	function resolveLocalNicknameForMessage(message: Message, author?: User): string {
		if (!$displayEnhancementSettingsStore.localNicknamesEnabled) return '';
		const resolvedUser = author || getUserByMessageAuthor(message);
		if (resolvedUser) {
			const key = getUserIdentityKey(resolvedUser);
			return key ? $localNicknamesStore[key] || '' : '';
		}
		const fallbackKey = (message.userId || '').trim();
		return fallbackKey ? $localNicknamesStore[fallbackKey] || '' : '';
	}

	function getMessageDisplayUsername(message: Message, author?: User): string {
		const fallback = (message.user || '').trim();
		const resolved = author || getUserByMessageAuthor(message);
		const baseName = $displayEnhancementSettingsStore.removeNicknamesEnabled
			? resolved?.username || fallback || get(_)('messages.unknown_user')
			: fallback || resolved?.username || get(_)('messages.unknown_user');
		const localNickname = resolveLocalNicknameForMessage(message, resolved);
		return localNickname || baseName;
	}

	$: roleLabelMap = (() => {
		const labels: Record<string, string> = { ...fallbackRoleLabels };
		for (const role of $roleDefinitions) {
			labels[role.roleName] = role.displayName;
		}
		return labels;
	})();

	function getUserTopRoleName(user: User | undefined): string {
		if (!user) return 'guest';
		if (user.highestRole) return user.highestRole;
		return user.dbUserId ? 'member' : 'guest';
	}

	function getRoleBadgeTone(roleName: string): 'owner' | 'admin' | 'mod' | 'default' {
		if (roleName === 'owner') return 'owner';
		if (roleName === 'admin') return 'admin';
		if (roleName === 'mod') return 'mod';
		return 'default';
	}

	function getTopRoleBadgeLabel(user: User | undefined): string | null {
		if (!user || !$displayEnhancementSettingsStore.topRoleEverywhereEnabled) return null;
		const roleName = getUserTopRoleName(user);
		return roleLabelMap[roleName] || roleName;
	}

	function getTopRoleBadgeTone(user: User | undefined): 'owner' | 'admin' | 'mod' | 'default' {
		return getRoleBadgeTone(getUserTopRoleName(user));
	}

	function shouldShowStaffTag(user: User | undefined): boolean {
		if (!user || !$displayEnhancementSettingsStore.staffTagEnabled) return false;
		const roleName = getUserTopRoleName(user);
		return roleName === 'owner' || roleName === 'admin' || roleName === 'mod';
	}

	function getUserByMentionValue(mentionToken: string): User | undefined {
		const normalized = mentionToken.trim().replace(/^@/, '').toLowerCase();
		if (!normalized || normalized === 'everyone' || normalized === 'here' || normalized === 'all') {
			return undefined;
		}
		return userByMentionValue.get(normalized);
	}

	function isOwnPopoutTarget(user: User): boolean {
		if (!$currentUser) return false;
		if ($currentUser.id && user.id === $currentUser.id) return true;
		if ($currentUser.dbUserId && user.dbUserId && user.dbUserId === $currentUser.dbUserId) return true;
		return false;
	}

	function openUserPopoutForUser(user: User, anchor: HTMLElement): void {
		popoutUser = user;
		popoutAnchorElement = anchor;
		popoutIsOwnProfile = isOwnPopoutTarget(user);
		showUserPopout = true;
	}

	function handleUsernameClick(event: MouseEvent, message: Message, resolvedUser?: User): void {
		const target = event.currentTarget as HTMLElement | null;
		if (!target || !$displayEnhancementSettingsStore.clickableMentionsEnabled) return;
		const user = resolvedUser || getUserByMessageAuthor(message);
		if (!user) return;
		openUserPopoutForUser(user, target);
	}

	/** Right-click a message author name: open the user popout (which carries
	 * the moderation section for owner/admin) instead of the message menu. */
	function handleUsernameContextMenu(event: MouseEvent, message: Message, resolvedUser?: User): void {
		event.preventDefault();
		event.stopPropagation();
		const target = event.currentTarget as HTMLElement | null;
		if (!target) return;
		const user = resolvedUser || getUserByMessageAuthor(message);
		if (!user) return;
		openUserPopoutForUser(user, target);
	}

	async function handleMarkdownContentClick(event: MouseEvent): Promise<void> {
		const target = event.target as HTMLElement | null;
		if (!target) return;
		const placeTokenEl = target.closest('.mention-token-place');
		if (placeTokenEl instanceof HTMLElement) {
			const placeId = placeTokenEl.dataset.placeId || '';
			if (!placeId) return;
			const layerId = placeTokenEl.dataset.placeLayerId || '';
			const poiId = placeTokenEl.dataset.placePoiId || '';
			event.preventDefault();
			event.stopPropagation();
			await openPreferredMapSurface(placeId, { layerId: layerId || null, poiId: poiId || null });
			return;
		}
		const refTokenEl = target.closest('[data-ref-kind]');
		if (refTokenEl instanceof HTMLElement) {
			const refKind = refTokenEl.dataset.refKind;
			const refId = refTokenEl.dataset.refId;
			if (refKind && refId) {
				let navRef: NavRef;
				switch (refKind) {
					case 'user':
						navRef = { kind: 'user', userId: refId };
						break;
					case 'channel':
						navRef = { kind: 'channel', channelId: refId };
						break;
					case 'forum_post':
						navRef = { kind: 'forum_post', postId: refId };
						break;
					case 'wiki_page':
						navRef = { kind: 'wiki_page', pageId: refId };
						break;
					case 'gallery_work':
						navRef = { kind: 'gallery_work', workId: refId };
						break;
					default:
						return;
				}
				event.preventDefault();
				event.stopPropagation();
				await navigateToRef(navRef);
				return;
			}
		}
		if (!$displayEnhancementSettingsStore.clickableMentionsEnabled) return;
		const mentionTokenEl = target.closest('.mention-token');
		if (!(mentionTokenEl instanceof HTMLElement)) return;
		const mentionText = mentionTokenEl.textContent || '';
		event.preventDefault();
		event.stopPropagation();
		const user = getUserByMentionValue(mentionText);
		const username = user?.username || mentionText.replace(/^@/, '').trim();
		if (!username) return;
		if (browser && navigator.clipboard) {
			try {
				await navigator.clipboard.writeText(username);
			} catch {
				// no-op
			}
		}
		showToast(get(_)('msgl.copied'), 'info', 1200);
	}

	function canUseRevealAllSpoilers(): boolean {
		if (!$displayEnhancementSettingsStore.revealAllSpoilersEnabled) return false;
		const minRole = $displayEnhancementSettingsStore.revealAllSpoilersMinRole;
		const minPriority = REVEAL_ROLE_PRIORITY[minRole] ?? REVEAL_ROLE_PRIORITY.member;
		const currentRole = ($currentUser?.highestRole as RevealAllSpoilersMinRole) ||
			($currentUser?.dbUserId ? 'member' : 'guest');
		const currentPriority = REVEAL_ROLE_PRIORITY[currentRole] ?? REVEAL_ROLE_PRIORITY.guest;
		return currentPriority >= minPriority;
	}
	function handleContextMenu(event: MouseEvent, message: Message) {
		// Nothing in this menu works on a message the server does not have; the row has its own buttons.
		if (isUnsentRow(message)) return;
		event.preventDefault();
		event.stopPropagation();
		// Prefer real coords; fallback for keyboard/actions that lack them
		const x = typeof event.clientX === 'number' && event.clientX > 0
			? event.clientX
			: Math.round(window.innerWidth / 2);
		const y = typeof event.clientY === 'number' && event.clientY > 0
			? event.clientY
			: Math.round(window.innerHeight / 3);
		contextMenuMessage = message;
		contextMenuX = x;
		contextMenuY = y;
		// An admin may have switched it since this list was opened, and guests get no news of that.
		if (loreAvailable && isGuestAccount($currentUser)) myLoreAccess.refresh();
		// Keep promote badges fresh for the message being inspected.
		if (shouldFetchPromotes(loreAvailable, message, roomKeep)) void fetchPromotesForMessage(message.id);
		// Defer open so the same right-click event cannot instantly close the menu
		// via overlay/window handlers mid-dispatch.
		requestAnimationFrame(() => {
			contextMenuVisible = true;
		});
	}

	// --- Promote to Lore (spec 2026-08-28 P1.4) ---
	let loreAvailable = false;
	let showPromoteModal = false;
	let promoteModalMessage: Message | null = null;
	// Sticky-true probe, re-probed on failure (same pattern as ChannelSidebar).
	void hasAddonCapability('lore').then((ok) => {
		loreAvailable = ok;
	});

	/** This person's own Lore rights, asked only on a server that has Lore. */
	let loreAccess: MyLoreAccess = { state: 'loading' };
	let stopLoreAccess: (() => void) | null = null;
	$: if (loreAvailable && !stopLoreAccess) stopLoreAccess = myLoreAccess.subscribe((next) => { loreAccess = next; });
	onDestroy(() => stopLoreAccess?.());
	$: canPromoteToLore = loreAvailable && loreControls(loreAccess, $currentUser).canPromote;

	// An Announcement channel offers a member only what the server lets them do there.
	$: roomLimits = announcementMenuLimits(activeMessageChannel?.type, $currentUser?.highestRole);
	// Role reactions: staff link emoji on a message in a shared room to roles.
	$: canSetRoleReactions = canLinkRolesToReactions($currentUser, activeMessageChannel);
	let roleReactionsMessageId: string | null = null;
	let roleReactionsChannelId: string | null = null;
	function handleRoleReactions(): void {
		if (!contextMenuMessage) return;
		roleReactionsMessageId = contextMenuMessage.id;
		roleReactionsChannelId = activeChannelId;
		contextMenuVisible = false;
	}

	function handlePromoteToLore(): void {
		if (!contextMenuMessage) return;
		if (blockedForServerReadable('lore', contextMenuMessage)) {
			contextMenuVisible = false;
			return;
		}
		promoteModalMessage = contextMenuMessage;
		showPromoteModal = true;
		contextMenuVisible = false;
	}

	function handleEdit() {
		if (!contextMenuMessage) return;
		editingMessageId = contextMenuMessage.id;
		editText = contextMenuMessage.text;
		contextMenuVisible = false;
	}
	/** Once more, with the words that were not saved. */
	function editAgain(message: Message, words: string): void {
		editingMessageId = message.id;
		editText = words;
	}
	/** False while the edit has to stay open: the chat filter or the encryption kept it back, and said so. */
	async function saveEdit(messageId: string, text?: string): Promise<boolean> {
		const next = filterOutgoing((text ?? editText).trim());
		if (next === null || (next && !(await editMessage(activeChannelId, messageId, next)))) return false;
		if (editingMessageId === messageId) cancelEdit();
		return true;
	}
	function cancelEdit() {
		editingMessageId = null;
		editText = '';
	}
	function handleDelete() {
		if (!contextMenuMessage) return;
		messageToDelete = contextMenuMessage;
		showDeleteConfirm = true;
		contextMenuVisible = false;
	}
	function confirmDeleteMessage() {
		if (messageToDelete) {
			deleteMessage(activeChannelId, messageToDelete.id);
		}
		showDeleteConfirm = false;
	}
	function handlePin() {
		if (!contextMenuMessage) return;
		togglePinMessage(activeChannelId, contextMenuMessage.id);
		contextMenuVisible = false;
	}
	function handleReply(message?: Message) {
		const targetMessage = message || contextMenuMessage;
		if (!targetMessage) return;
		onReply(targetMessage);
		contextMenuVisible = false;
	}

	function isPersonalPinnedMessage(messageId: string): boolean {
		return personalPinnedMessageIdSet.has(messageId);
	}

	function handleQuickMention(message?: Message): void {
		const targetMessage = message || contextMenuMessage;
		if (!targetMessage || !$displayEnhancementSettingsStore.quickMentionEnabled) return;
		onQuickMention(targetMessage);
		contextMenuVisible = false;
	}

	function handleTogglePersonalPin(message?: Message): void {
		const targetMessage = message || contextMenuMessage;
		if (!targetMessage || !$displayEnhancementSettingsStore.personalPinsEnabled) return;
		togglePersonalPin(activeChannelId, targetMessage.id);
		contextMenuVisible = false;
	}

	function handleUtilityPinToggle(message: Message): void {
		if (!$displayEnhancementSettingsStore.messageUtilitiesEnabled) return;
		togglePinMessage(activeChannelId, message.id);
	}

	function handleUtilityEdit(message: Message): void {
		if (!$displayEnhancementSettingsStore.messageUtilitiesEnabled) return;
		if (!isOwnMessage(message)) return;
		editingMessageId = message.id;
		editText = message.text;
	}

	function getAuthToken(): string | null {
		return getSessionAuthToken();
	}

	function getDeleteConfirmMessage(message: Message | null): string {
		const attachmentCount = countMessageAttachments(message);
		if (attachmentCount > 0) {
			return get(_)('messages.confirm.delete_message_with_uploads', { values: { count: attachmentCount } });
		}
		return get(_)('messages.confirm.delete_message');
	}

	async function resolveTargetAlbum(
		token: string,
		scopeType: MediaAlbumScopeType,
		scopeId: string
	): Promise<{ id: number; name: string } | null> {
		const albums = await listMediaAlbums(token, scopeType, scopeId, 200);
		const t = get(_);
		const makeOne = async () => {
			const name = await askText({ title: t('ask.new_album'), label: t('ask.name'), value: t('msgl.general'), confirm: t('ask.create'), cancel: t('common.cancel') });
			if (!name) return null;
			const created = await createMediaAlbum(token, { scopeType, scopeId, name });
			return { id: created.id, name: created.name };
		};
		if (albums.length === 0) return makeOne();
		const picked = await askChoice({
			title: t('ask.choose_album'), cancel: t('common.cancel'),
			choices: [
				...albums.map((album) => ({ value: String(album.id), label: album.name, detail: String(album.itemCount) })),
				{ value: 'new', label: t('ask.new_album_more') }
			]
		});
		if (picked === 'new') return makeOne();
		const album = albums.find((entry) => String(entry.id) === picked);
		return album ? { id: album.id, name: album.name } : null;
	}

	function getAlbumScopeFromCurrentChannel(): { scopeType: MediaAlbumScopeType; scopeId: string } | null {
		const activeChannel = $channels.find((channel) => channel.id === activeChannelId);
		if (!activeChannel?.id) return null;
		const scopeType: MediaAlbumScopeType =
			activeChannel.type === 'dm' || activeChannel.type === 'group' ? 'dm' : 'channel';
		return {
			scopeType,
			scopeId: activeChannel.id
		};
	}

	async function handleDownload() {
		if (!contextMenuMessage) return;
		try {
			const attachmentItems = getMessageAttachmentActionItems(contextMenuMessage);
			const selectedItems = await selectAttachmentActionItems(attachmentItems);
			if (!selectedItems || selectedItems.length === 0) return;
			for (const item of selectedItems) {
				await downloadAttachment(item.fileUrl, item.fileName, item.attachmentEncryption);
			}
		} catch (error) {
			console.error('Download failed:', error);
		}
		contextMenuVisible = false;
	}

	/** What was covered in the conversation stays covered where it is copied to. */
	const staysSpoiler = (message: Message): boolean => Boolean(message.isSpoiler || activeMessageChannel?.forceSpoiler);

	async function handleAddToAlbum(): Promise<void> {
		if (!contextMenuMessage) return;
		const targetMessage = contextMenuMessage;
		// Albums are server-readable: the index keeps the file name and message id. Kept content goes
		// only when every member of the conversation agreed to that, and then as a fresh copy.
		const keptContent = keepReasonFor(targetMessage, roomKeep) !== null;
		const albumBlock = serverReadableActionBlock('album', targetMessage, roomKeep, { album: roomAlbumsOpen });
		if (albumBlock) {
			showToast(albumBlock, 'info');
			contextMenuVisible = false;
			return;
		}

		const token = getAuthToken();
		if (!token) {
			showToast(get(_)('msgl.login_albums'), 'warning');
			contextMenuVisible = false;
			return;
		}

		const attachmentItems = getMessageAttachmentActionItems(targetMessage);
		if (attachmentItems.length === 0) {
			contextMenuVisible = false;
			return;
		}
		const selectedItems = await selectAttachmentActionItems(attachmentItems);
		if (!selectedItems || selectedItems.length === 0) {
			contextMenuVisible = false;
			return;
		}

		const scope = getAlbumScopeFromCurrentChannel();
		if (!scope) {
			showToast(get(_)('msgl.scope_unknown'), 'error');
			contextMenuVisible = false;
			return;
		}

		try {
			// The cache said everyone agreed; ask the server before a readable copy is uploaded.
			if (keptContent && !(await confirmAlbumsAgreed(scope.scopeId))) {
				showToast(albumsHint(keepReasonFor(targetMessage, roomKeep) ?? 'checking'), 'info');
				return;
			}
			const outcome = await addMessageAttachmentsToAlbum({
				keepOnDevice: false,
				messageId: targetMessage.id,
				items: selectedItems,
				spoiler: staysSpoiler(targetMessage),
				resolveAlbum: () => resolveTargetAlbum(token, scope.scopeType, scope.scopeId),
				addItem: async (albumId, payload) => {
					if (!keptContent) return addMediaAlbumItem(token, albumId, payload);
					// The conversation's own file is ciphertext, and its message id is not the album's
					// business: decrypt here and give the album a copy of its own.
					const source = selectedItems.find((item) => item.fileUrl === payload.attachmentUrl);
					const blob = source ? await readAttachmentBlob(source, scope.scopeId) : null;
					if (!source || !blob) throw new Error('The file could not be read on this device');
					const uploaded = await uploadAlbumFile(scope.scopeId, galleryFileFrom(blob, source));
					return addMediaAlbumItem(token, albumId, {
						attachmentUrl: uploaded.fileUrl,
						attachmentName: source.fileName,
						attachmentSize: uploaded.fileSize,
						attachmentMime: uploaded.mimeType ?? undefined,
						spoiler: payload.spoiler
					});
				}
			});
			if (outcome.status === 'blocked') {
				blockedForServerReadable('album', targetMessage);
			} else if (outcome.status === 'added' && outcome.count > 0) {
				showToast(outcome.count === 1 ? get(_)('msgl.added_one', { values: { album: outcome.albumName } }) : get(_)('msgl.added_other', { values: { n: outcome.count, album: outcome.albumName } }), 'info');
			}
		} catch (error) {
			console.error('Adding files to the album failed:', error);
			showToast(get(_)('msgl.add_failed'), 'error');
		} finally {
			contextMenuVisible = false;
		}
	}

	// "Add to gallery": a new copy of the message's media in a gallery the person chooses.
	let galleryTargetMessage: Message | null = null;
	let galleryTargetItems: MessageAttachmentActionItem[] = [];
	let galleryTargetPrivate = false;
	let galleryTargetChannelId: string | null = null;
	let addToGalleryBusy = false;
	$: galleryChoices = $channels.filter((channel) => channel.type === 'gallery');

	async function handleAddToGallery(): Promise<void> {
		const targetMessage = contextMenuMessage;
		contextMenuVisible = false;
		if (!targetMessage) return;
		// Galleries are server-readable. Kept content goes only if the person turned the setting on.
		const hint = serverReadableActionBlock('gallery', targetMessage, roomKeep, { gallery: $privateMediaToGallery });
		if (hint) {
			showToast(hint, 'info');
			return;
		}
		if (!getAuthToken()) {
			showToast(get(_)('msgl.login_albums'), 'warning');
			return;
		}
		const media = galleryAttachmentItems(getMessageAttachmentActionItems(targetMessage));
		const selected = await selectAttachmentActionItems(media);
		if (!selected || selected.length === 0) return;
		galleryTargetItems = selected;
		galleryTargetPrivate = keepReasonFor(targetMessage, roomKeep) !== null;
		galleryTargetChannelId = activeChannelId;
		galleryTargetMessage = targetMessage;
	}

	function closeAddToGallery(): void {
		if (addToGalleryBusy) return;
		galleryTargetMessage = null;
		galleryTargetItems = [];
	}

	async function sendToGallery(gallery: Channel): Promise<void> {
		if (addToGalleryBusy || galleryTargetItems.length === 0) return;
		const sourceChannelId = galleryTargetChannelId;
		addToGalleryBusy = true;
		try {
			const result = await addAttachmentsToGallery({
				galleryChannelId: gallery.id,
				galleryName: gallery.name,
				items: galleryTargetItems,
				spoiler: galleryTargetMessage ? staysSpoiler(galleryTargetMessage) : false,
				fetchAttachment: (item) => readAttachmentBlob(item, sourceChannelId)
			});
			if (result.uploaded > 0) {
				showToast(
					result.uploaded === 1
						? get(_)('add_to_gallery.sent_one', { values: { gallery: gallery.name } })
						: get(_)('add_to_gallery.sent_other', { values: { n: result.uploaded, gallery: gallery.name } }),
					'info'
				);
			}
			if (result.errors.length > 0) {
				console.error('Add to gallery:', result.errors);
				showToast(get(_)('add_to_gallery.failed', { values: { n: result.errors.length } }), 'error');
			}
		} catch (error) {
			console.error('Add to gallery failed:', error);
			showToast(get(_)('add_to_gallery.failed', { values: { n: galleryTargetItems.length } }), 'error');
		} finally {
			addToGalleryBusy = false;
			galleryTargetMessage = null;
			galleryTargetItems = [];
		}
	}

	/** The attachment's bytes as this device can read them: decrypted when it arrived encrypted. */
	async function readAttachmentBlob(item: MessageAttachmentActionItem, channelId: string | null): Promise<Blob | null> {
		const blob = await downloadWithBoosters(getFileUrl(item.fileUrl));
		const encryption = item.attachmentEncryption;
		if (!encryption || encryption.scheme !== 'dm-e2ee-v1') return blob;
		if (!channelId) return null;
		return decryptAttachmentBlob(channelId, new Blob([await blob.arrayBuffer()]), encryption);
	}

	function getQuoteSourceText(message: Message): string {
		if (message.text?.trim()) return message.text.trim();
		if (message.type === 'gif' && message.gifUrl) return `[GIF] ${message.gifUrl}`;
		if (message.type === 'emoji' && message.emojiName) return `:${message.emojiName}:`;
		if (message.files?.length) {
			if (message.files.length === 1) return `[file] ${message.files[0].fileName}`;
			return `[files] ${message.files.map((entry) => entry.fileName).join(', ')}`;
		}
		if (message.fileName) return `[file] ${message.fileName}`;
		return '[message]';
	}

	function getAlbumAnnouncementMeta(message: Message): { name: string; kind: 'opened' | 'shared' } | null {
		const text = (message.text || '').trim();
		if (!text) return null;
		const openedMatch = text.match(/^Opened album "(.+?)"/i);
		if (openedMatch?.[1]) {
			return { name: openedMatch[1], kind: 'opened' };
		}
		const sharedMatch = text.match(/^Shared \d+ photos in album "(.+?)"/i);
		if (sharedMatch?.[1]) {
			return { name: sharedMatch[1], kind: 'shared' };
		}
		return null;
	}

	function normalizeAlbumName(value: string): string {
		return value.trim().toLowerCase();
	}

	function getRecentAlbumAnnouncementUploadCount(name: string): number {
		return recentAlbumAnnouncementUploadCounts.get(normalizeAlbumName(name)) || 0;
	}

	function recordAlbumAnnouncementUpload(name: string, count: number): void {
		const key = normalizeAlbumName(name);
		const next = new Map(recentAlbumAnnouncementUploadCounts);
		next.set(key, (next.get(key) || 0) + count);
		recentAlbumAnnouncementUploadCounts = next;
	}

	function getAlbumAnnouncementPreviewFiles(message: Message): FileAttachment[] {
		if (!Array.isArray(message.files)) return [];
		return message.files
			.filter((fileAttachment) => {
				if (!fileAttachment?.fileUrl || !fileAttachment?.fileName) return false;
				if (isEncryptedAttachment(fileAttachment)) return false;
				return isImage(fileAttachment.fileName) || isVideo(fileAttachment.fileName);
			})
			.slice(0, 4);
	}

	function openAlbumPanel(): void {
		openMediaAlbumsSurface(activeChannelId);
	}

	function getAlbumAnnouncementStatusLabel(meta: AlbumAnnouncementMeta, itemCount = 0): string {
		if (albumAnnouncementUploadName === meta.name) return get(_)('media_albums.uploading');
		const recentCount = getRecentAlbumAnnouncementUploadCount(meta.name);
		if (recentCount > 0) return get(_)('msgl.added_status', { values: { n: recentCount } });
		if (itemCount > 0) return get(_)('msgl.items_count', { values: { n: itemCount } });
		return get(_)('msgl.click_upload');
	}

	function getAlbumAnnouncementSupportText(meta: AlbumAnnouncementMeta, itemCount = 0): string {
		if (albumAnnouncementUploadName === meta.name) {
			return get(_)('message_content.album_uploading_support');
		}
		const recentCount = getRecentAlbumAnnouncementUploadCount(meta.name);
		if (itemCount > 0) {
			return recentCount > 0
				? get(_)('msgl.open_albums_latest')
				: get(_)('message_content.album_open_browse');
		}
		if (recentCount > 0) {
			return get(_)('msgl.upload_done');
		}
		return get(_)('msgl.click_first');
	}

	function handleAlbumAnnouncementActivate(meta: AlbumAnnouncementMeta, hasFiles: boolean, message?: Message): void {
		if (blockedForServerReadable('album', message)) return;
		if (!hasFiles && albumAnnouncementUploadName === meta.name) return;
		if (hasFiles) {
			openAlbumPanel();
			return;
		}
		triggerAlbumAnnouncementUpload(meta);
	}

	function handleAlbumAnnouncementKeydown(event: KeyboardEvent, meta: AlbumAnnouncementMeta, hasFiles: boolean, message?: Message): void {
		if (event.key !== 'Enter' && event.key !== ' ') return;
		event.preventDefault();
		handleAlbumAnnouncementActivate(meta, hasFiles, message);
	}

	/** Nothing said in a live room is saved, but the server would keep a file that goes into an album from there. */
	function noFilesFromHere(): boolean {
		if (!isLiveRoom(activeMessageChannel)) return false;
		showToast(get(_)('chat_composer.live_no_files'), 'info');
		return true;
	}

	function triggerAlbumAnnouncementUpload(meta: AlbumAnnouncementMeta, message?: Message): void {
		if (blockedForServerReadable('album', message)) return;
		if (noFilesFromHere()) return;
		if (albumAnnouncementUploadName) return;
		pendingAlbumUploadMeta = meta;
		pendingAlbumUploadMessage = message ?? null;
		albumAnnouncementUploadInput?.click();
	}

	async function uploadFilesToAlbumAnnouncement(
		meta: AlbumAnnouncementMeta,
		fileList: FileList | File[],
		message: Message | null = null
	): Promise<void> {
		if (blockedForServerReadable('album', message)) return;
		if (noFilesFromHere()) return;
		const token = getAuthToken();
		if (!token) {
			showToast(get(_)('msgl.login_upload_albums'), 'warning');
			return;
		}

		const scope = getAlbumScopeFromCurrentChannel();
		if (!scope) {
			showToast(get(_)('msgl.scope_unknown2'), 'error');
			return;
		}

		const files = Array.from(fileList).filter((file) => file.size > 0);
		if (files.length === 0) return;

		albumAnnouncementUploadName = meta.name;
		try {
			const albums = await listMediaAlbums(token, scope.scopeType, scope.scopeId, 200);
			let targetAlbum =
				albums.find((album) => normalizeAlbumName(album.name) === normalizeAlbumName(meta.name)) || null;
			if (!targetAlbum) {
				const shouldCreate = await confirmAction({
					title: get(_)('msgl.recreate_title', { values: { name: meta.name } }),
					body: get(_)('msgl.recreate_body'),
					confirm: get(_)('msgl.recreate_btn')
				});
				if (!shouldCreate) return;
				targetAlbum = await createMediaAlbum(token, {
					scopeType: scope.scopeType,
					scopeId: scope.scopeId,
					name: meta.name
				});
			}

			let addedCount = 0;
			for (const file of files) {
				const uploaded = await uploadAlbumFile(scope.scopeId, file);
				await addMediaAlbumItem(token, targetAlbum.id, {
					attachmentUrl: uploaded.fileUrl,
					attachmentName: uploaded.fileName,
					attachmentSize: uploaded.fileSize,
					attachmentMime: uploaded.mimeType
				});
				addedCount += 1;
			}

			if (addedCount > 0) {
				recordAlbumAnnouncementUpload(meta.name, addedCount);
				showToast(addedCount === 1 ? get(_)('msgl.added_one', { values: { album: targetAlbum.name } }) : get(_)('msgl.added_other', { values: { n: addedCount, album: targetAlbum.name } }), 'info');
			}
		} catch (error) {
			console.error('Uploading into the album failed:', error);
			showToast(get(_)('msgl.upload_failed_album'), 'error');
		} finally {
			albumAnnouncementUploadName = null;
		}
	}

	function handleAlbumAnnouncementUploadChange(event: Event): void {
		const input = event.currentTarget as HTMLInputElement | null;
		if (!input?.files?.length || !pendingAlbumUploadMeta) {
			if (input) input.value = '';
			pendingAlbumUploadMeta = null;
			return;
		}
		const targetMeta = pendingAlbumUploadMeta;
		const targetMessage = pendingAlbumUploadMessage;
		pendingAlbumUploadMeta = null;
		pendingAlbumUploadMessage = null;
		const files = input.files;
		input.value = '';
		void uploadFilesToAlbumAnnouncement(targetMeta, files, targetMessage);
	}

	function openAlbumAnnouncementPreview(message: Message, fileAttachment: FileAttachment): void {
		const resolvedUrl = getFileUrl(fileAttachment.fileUrl);
		if (isVideo(fileAttachment.fileName)) {
			enlargeVideo(resolvedUrl);
			return;
		}
		const imageGallery = getAlbumAnnouncementPreviewFiles(message)
			.filter((entry) => isImage(entry.fileName))
			.map((entry) => getFileUrl(entry.fileUrl));
		enlargeImage(resolvedUrl, imageGallery.length > 0 ? imageGallery : [resolvedUrl]);
	}

	async function handleCopyQuote(): Promise<void> {
		if (!contextMenuMessage) return;

		const activeChannel = $channels.find((channel) => channel.id === activeChannelId);
		const quoteText = formatCustomQuote(
			{
				user: contextMenuMessage.user,
				text: getQuoteSourceText(contextMenuMessage),
				timestamp: contextMenuMessage.timestamp,
				channel: activeChannel?.name || activeChannelId,
				messageId: contextMenuMessage.id
			},
			$customQuoteSettingsStore
		);

		try {
			await navigator.clipboard.writeText(quoteText);
		} catch {
			// No clipboard here (plain http, or refused): show the text to copy by hand.
			void askText({ title: get(_)('msgl.copy_quote'), value: quoteText, multiline: true, readonly: true, confirm: get(_)('login.wizard.step_done'), cancel: get(_)('common.cancel') });
		} finally {
			contextMenuVisible = false;
		}
	}

	async function handleCopyMessageLink(): Promise<void> {
		if (!contextMenuMessage) return;
		const deepLink = messageLink(window.location, activeChannelId, contextMenuMessage.id);
		try {
			await navigator.clipboard.writeText(deepLink);
		} catch {
			// No clipboard here (plain http, or refused): show the text to copy by hand.
			void askText({ title: get(_)('msgl.copy_link'), value: deepLink, multiline: true, readonly: true, confirm: get(_)('login.wizard.step_done'), cancel: get(_)('common.cancel') });
		} finally {
			contextMenuVisible = false;
		}
	}
	let showForwardDialog = false;
	let forwardMessage: Message | null = null;
	function handleForward() {
		if (!contextMenuMessage) return;
		if (blockedForServerReadable('forward', contextMenuMessage)) {
			contextMenuVisible = false;
			return;
		}
		forwardMessage = contextMenuMessage;
		showForwardDialog = true;
		contextMenuVisible = false;
	}
	/** Hover-bar forward (2026-08-27: forward existed only in the context
	 * menu — the report asked why it was missing from the react bar). */
	function handleForwardFromBar(message: Message): void {
		if (blockedForServerReadable('forward', message)) return;
		forwardMessage = message;
		showForwardDialog = true;
	}
	function handleAddReaction() {
		if (!contextMenuMessage) return;
		// Open emoji picker at the context menu position
		recordQuickReactionTelemetry('picker_open');
		reactionPickerMessageId = contextMenuMessage.id;
		reactionPickerChannelId = activeChannelId;
		reactionPickerX = contextMenuX;
		reactionPickerY = contextMenuY;
		ensureEmojiPickerLoaded();
		showReactionPicker = true;
		contextMenuVisible = false;
	}

	async function handleTranslate() {
		if (!contextMenuMessage?.text?.trim()) return;
		const targetMessage = contextMenuMessage;
		const settings = await getTranslatorSettingsResolved();
		if (!settings.providerUrl) {
			showToast(get(_)('msgl.translator_model'), 'warning');
			contextMenuVisible = false;
			return;
		}

		if (translatedMessages[targetMessage.id] || translationErrors[targetMessage.id]) {
			const next = { ...translatedMessages };
			delete next[targetMessage.id];
			translatedMessages = next;
			const nextErrors = { ...translationErrors };
			delete nextErrors[targetMessage.id];
			translationErrors = nextErrors;
			contextMenuVisible = false;
			return;
		}

		contextMenuVisible = false;
		// Under experimental encryption the decrypted text goes to the member's translation
		// service only after they agree, once per room per session.
		const allowed = await mayTranslate({
			roomKey: translationRoomKey(getServerUrl(), $currentUser?.dbUserId ?? $currentUser?.id, activeChannelId),
			reason: keepReasonFor(targetMessage, roomKeep),
			providerUrl: settings.providerUrl,
			ask: (request) => confirmAction(request)
		});
		if (!allowed) return;

		translatingMessageIds = new Set([...translatingMessageIds, targetMessage.id]);
		try {
			const translated = await requestTranslationDetailed(targetMessage.text, settings);
			translatedMessages = { ...translatedMessages, [targetMessage.id]: translated.translatedText };
			translationSourceLangs = { ...translationSourceLangs, [targetMessage.id]: translated.detectedLanguage ?? '' };
		} catch (error) {
			const message = error instanceof Error ? error.message : get(_)('msgl.translation_failed');
			translationErrors = { ...translationErrors, [targetMessage.id]: message };
		} finally {
			const next = new Set(translatingMessageIds);
			next.delete(targetMessage.id);
			translatingMessageIds = next;
		}
	}

	function openReactionPicker(event: MouseEvent, messageId: string) {
		if (!canReact) return;
		event.stopPropagation();
		recordQuickReactionTelemetry('picker_open');
		reactionPickerMessageId = messageId;
		reactionPickerChannelId = activeChannelId;
		reactionPickerX = event.clientX;
		reactionPickerY = event.clientY;
		ensureEmojiPickerLoaded();
		showReactionPicker = true;
	}
	function handleReactionSelect(event: CustomEvent<{ emoji: Emoji }>) {
		if (!reactionPickerMessageId || !reactionPickerChannelId) return;
		// Toggle, never blindly add — picking an emoji you already reacted
		// with must remove it, not stack a duplicate react.
		toggleReaction(reactionPickerMessageId, event.detail.emoji.id, reactionPickerChannelId);
		closeReactionPicker();
	}
	function getCurrentIdentityIds(): string[] {
		return Array.from(ownIdentityIds);
	}

	function isOwnMessage(message: Message): boolean {
		if (!$currentUser) return false;
		// Authorship is the account id, as the server decides it; display names are reusable.
		// REST live sends carry the bare account id.
		if ($currentUser.dbUserId && message.userId === String($currentUser.dbUserId)) return true;
		return ownIdentityIds.has(message.userId);
	}

	$: currentUserModeratorTools = userHasModeratorTools($currentUser);
	// Guests see reactions but the server refuses theirs; a live room has none.
	$: canReact = canReactToMessages($currentUser, activeMessageChannel);
	$: canUseDeletionMode = currentUserModeratorTools && !activeChannelIsPrivateConversation;
	$: deletionModeEnabled = canUseDeletionMode && Boolean(activeChannelId) && $deletionModeChannel === activeChannelId;
	// Leaving the channel ends it: one click there deletes for everyone.
	onDestroy(() => { if (get(deletionModeChannel) === activeChannelId) endDeletionMode(); });

	// Someone else's message needs a higher rank than its author's, as the server checks; with the
	// owner's "Admins can act on other admins" switch on, an admin also reaches another admin's
	// message (deletion mode is never offered in a DM or group).
	// Reactive so the affordances follow role and roster updates.
	$: canDeleteMessage = (message: Message): boolean =>
		isOwnMessage(message) || (canUseDeletionMode && voiceModeratorOutranks($currentUser?.highestRole, voiceMemberRole(message.userId, $users, $serverMembers), $staffPeerActions.adminsOnAdmins));

	function setDeletionModeDeleting(messageId: string, deleting: boolean): void {
		const next = new Set(deletionModeDeletingIds);
		if (deleting) next.add(messageId);
		else next.delete(messageId);
		deletionModeDeletingIds = next;
	}

	function endDeletionMode(): void {
		deletionModeChannel.set(null);
	}

	function handleDeletionModeKeydown(event: KeyboardEvent): void {
		if (event.key === 'Escape' && deletionModeEnabled) endDeletionMode();
	}

	async function deleteFromDeletionMode(message: Message): Promise<void> {
		if (!deletionModeEnabled || !canDeleteMessage(message) || !activeChannelId) return;
		if (deletionModeDeletingIds.has(message.id)) return;
		setDeletionModeDeleting(message.id, true);
		try {
			await deleteMessage(activeChannelId, message.id);
		} finally {
			setDeletionModeDeleting(message.id, false);
		}
	}

	function getCurrentReactionIdentityIds(): string[] {
		return getCurrentIdentityIds();
	}
	function hasCurrentUserReaction(userIds?: string[]): boolean {
		if (!userIds || userIds.length === 0) return false;
		const currentIds = getCurrentReactionIdentityIds();
		return currentIds.some(id => userIds.includes(id));
	}
	function getReactionUsername(userId: string): string {
		if (userId.startsWith('user-')) {
			const dbUserId = Number(userId.substring(5));
			if (!Number.isNaN(dbUserId)) {
				const userRecord = userByDbId.get(dbUserId);
				if (userRecord?.username) return userRecord.username;
			}
		}
		return userBySocketId.get(userId)?.username || get(_)('messages.unknown_user');
	}
	function getReactionTooltip(userIds: string[]): string {
		return userIds.map(getReactionUsername).filter(Boolean).join(', ');
	}
	function toggleReaction(messageId: string, emojiId: string, channelId: string = activeChannelId) {
		if (!canReact) return;
		const message = messages.find(m => m.id === messageId);
		if (!message || !message.reactions) {
			addReaction(channelId, messageId, emojiId);
			return;
		}
		const userReacted = hasCurrentUserReaction(message.reactions[emojiId]);
		if (userReacted) {
			removeReaction(channelId, messageId, emojiId);
		} else {
			addReaction(channelId, messageId, emojiId);
		}
	}
	$: if (showReactionPicker && reactionPickerChannelId && activeChannelId !== reactionPickerChannelId) {
		closeReactionPicker();
	}
	$: if (showUserPopout) {
		ensureUserPopoutLoaded();
	}

	const QUICK_REACTION_NAME_CANDIDATES: string[][] = [
		['thumbsup', 'thumbs_up', 'thumb-up', 'like', '+1'],
		['heart', 'red_heart', 'love'],
		['joy', 'face_with_tears_of_joy', 'laughing'],
		['fire'],
		['eyes']
	];
	const QUICK_REACTION_VISIBLE_LIMIT = 3; // the hover toolbar shows three (§7.15)
	const QUICK_REACTION_EXISTING_LIMIT = 2;
	const QUICK_REACTION_ALIAS_SCAN_LIMIT = 320;
	let quickReactionEmojiById = new Map<string, Emoji>();
	let quickReactionFallbackPool: Emoji[] = [];
	let quickReactionCache = new Map<string, Emoji[]>();

	function normalizeEmojiLookupName(value: string | undefined): string {
		return (value || '').trim().toLowerCase().replace(/[^a-z0-9+]/g, '');
	}

	$: {
		const emojiCatalog = Array.isArray($emojis) ? $emojis.filter(entry => entry.type !== 'sticker') : [];
		const nextEmojiById = new Map<string, Emoji>();
		for (const emoji of emojiCatalog) {
			nextEmojiById.set(emoji.id, emoji);
		}
		quickReactionEmojiById = nextEmojiById;

		if (!$quickReactionSettingsStore.enabled || emojiCatalog.length === 0) {
			quickReactionFallbackPool = [];
			quickReactionCache = new Map();
		} else {
			const aliasScanPool =
				emojiCatalog.length > QUICK_REACTION_ALIAS_SCAN_LIMIT
					? emojiCatalog.slice(0, QUICK_REACTION_ALIAS_SCAN_LIMIT)
					: emojiCatalog;
			const selected: Emoji[] = [];
			const seen = new Set<string>();
			const addEmoji = (emoji: Emoji | undefined) => {
				if (!emoji || seen.has(emoji.id)) return;
				seen.add(emoji.id);
				selected.push(emoji);
			};

			for (const emojiId of $quickReactionSettingsStore.customEmojiIds) {
				addEmoji(nextEmojiById.get(emojiId));
				if (selected.length >= QUICK_REACTION_VISIBLE_LIMIT) {
					break;
				}
			}

			for (const aliases of QUICK_REACTION_NAME_CANDIDATES) {
				const match = aliasScanPool.find((emoji) => {
					const normalizedName = normalizeEmojiLookupName(emoji.name);
					const normalizedDisplayName = normalizeEmojiLookupName(emoji.displayName);
					return aliases.some(
						(alias) => alias === normalizedName || alias === normalizedDisplayName
					);
				});
				addEmoji(match);
				if (selected.length >= QUICK_REACTION_VISIBLE_LIMIT) break;
			}

			if (selected.length < QUICK_REACTION_VISIBLE_LIMIT) {
				for (const emoji of aliasScanPool) {
					addEmoji(emoji);
					if (selected.length >= QUICK_REACTION_VISIBLE_LIMIT) break;
				}
			}

			quickReactionFallbackPool = selected.slice(0, QUICK_REACTION_VISIBLE_LIMIT);
			quickReactionCache = new Map();
		}
	}

	function getQuickReactionEmojis(message: Message): Emoji[] {
		if (!$quickReactionSettingsStore.enabled) {
			return [];
		}

		if (quickReactionEmojiById.size === 0) {
			return [];
		}

		const reactionSignature = Object.entries(message.reactions || {})
			.sort((a, b) => a[0].localeCompare(b[0]))
			.map(([emojiId, userIds]) => `${emojiId}:${userIds.length}`)
			.join('|');
		const cacheKey = `${message.id}:${reactionSignature}`;
		const cached = quickReactionCache.get(cacheKey);
		if (cached) {
			return cached;
		}

		const selected: Emoji[] = [];
		const seen = new Set<string>();
		const addEmoji = (emoji: Emoji | undefined) => {
			if (!emoji || seen.has(emoji.id)) return;
			seen.add(emoji.id);
			selected.push(emoji);
		};

		if (message.reactions) {
			const topExisting = Object.entries(message.reactions)
				.sort((a, b) => b[1].length - a[1].length)
				.slice(0, QUICK_REACTION_EXISTING_LIMIT);
			for (const [emojiId] of topExisting) {
				addEmoji(quickReactionEmojiById.get(emojiId));
			}
		}

		for (const emoji of quickReactionFallbackPool) {
			addEmoji(emoji);
			if (selected.length >= QUICK_REACTION_VISIBLE_LIMIT) {
				break;
			}
		}

		const next = selected.slice(0, QUICK_REACTION_VISIBLE_LIMIT);
		quickReactionCache.set(cacheKey, next);
		return next;
	}

	function quickReactToMessage(messageId: string, emojiId: string): void {
		recordQuickReactionTelemetry('quick_strip_click');
		toggleReaction(messageId, emojiId);
	}

	function handleImageContextMenu(event: MouseEvent, message: Message) {
		handleContextMenu(event, message);
	}
	function formatFileSize(bytes?: number): string {
		if (!bytes) return '';
		if (bytes < 1024) return bytes + ' ' + get(_)('storage_center.unit_b');
		if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' ' + get(_)('storage_center.unit_kb');
		return (bytes / (1024 * 1024)).toFixed(1) + ' ' + get(_)('storage_center.unit_mb');
	}
	/** The one attachment URL builder (privacy/remoteMedia.ts): what is rendered is what is gated. */
	function getFileUrl(fileUrl?: string): string {
		// Plain: it is handed to other surfaces, which sign it where they show it.
		return plainUploadUrl(resolveAttachmentUrl(fileUrl).url);
	}

	function isEncryptedAttachment(attachment: { attachmentEncryption?: { scheme: 'dm-e2ee-v1'; iv: string } }): boolean {
		return attachment?.attachmentEncryption?.scheme === 'dm-e2ee-v1' && !!attachment?.attachmentEncryption?.iv;
	}

	async function downloadAttachment(
		fileUrl: string,
		fileName: string,
		attachmentEncryption?: { scheme: 'dm-e2ee-v1'; iv: string; mimeType?: string; originalSize?: number }
	): Promise<void> {
		const resolvedUrl = getFileUrl(fileUrl);
		const blobDownload = await downloadWithBoosters(resolvedUrl);

		if (!attachmentEncryption || attachmentEncryption.scheme !== 'dm-e2ee-v1') {
			const blob = blobDownload;
			const url = window.URL.createObjectURL(blob);
			const link = document.createElement('a');
			link.href = url;
			link.download = fileName;
			document.body.appendChild(link);
			link.click();
			document.body.removeChild(link);
			window.URL.revokeObjectURL(url);
			return;
		}

		if (!activeChannelId) {
			showToast(get(_)('messages.errors.cannot_decrypt_session'), 'error');
			return;
		}

		const encryptedBuffer = await blobDownload.arrayBuffer();
		let decrypted: Blob | null = null;
		try {
			decrypted = await decryptAttachmentBlob(
				activeChannelId,
				new Blob([encryptedBuffer]),
				attachmentEncryption
			);
		} catch (error) {
			console.error('Attachment decrypt failed:', error);
			decrypted = null;
		}
		if (!decrypted) {
			showToast(get(_)('messages.errors.decrypt_failed'), 'error');
			return;
		}

		const url = window.URL.createObjectURL(decrypted);
		const link = document.createElement('a');
		link.href = url;
		link.download = fileName;
		document.body.appendChild(link);
		link.click();
		document.body.removeChild(link);
		window.URL.revokeObjectURL(url);
	}
	function getReplyToMessage(replyToId?: string): Message | undefined {
		if (!replyToId) return undefined;
		// Fast path: the memoized visible-list index (t_14d68056).
		const cached = messageById.get(replyToId);
		if (cached) return cached;
		// Slow path: reply target older than the render window — bounded scan
		// from the end (replies usually reference recent messages).
		for (let i = messages.length - 1; i >= 0; i--) {
			if (messages[i].id === replyToId) return messages[i];
		}
		return undefined;
	}

	function getFilteredIncomingMessage(message: Message): ChatFilterResult {
		// Your own message is not one you receive: you see what the others see.
		if (isOwnMessage(message)) return { hidden: false, text: message.text || '', matchedTerms: [] };
		const cacheKey = `${message.id}:${message.text || ''}`;
		const cached = incomingFilterCache.get(cacheKey);
		if (cached) {
			return cached;
		}
		const next = applyChatFilter(message.text || '', 'incoming', $chatFilterStore);
		incomingFilterCache.set(cacheKey, next);
		return next;
	}
	// Jump to referenced message
	let highlightedMessageId: string | null = null;
	function jumpToMessage(messageId: string) {
		const messageElement = document.getElementById(messageDomScope ? `message-${messageDomScope}-${messageId}` : `message-${messageId}`);
		if (messageElement) {
			messageElement.scrollIntoView({ behavior: 'smooth', block: 'center' });
			// Highlight the message briefly
			highlightedMessageId = messageId;
			setTimeout(() => {
				highlightedMessageId = null;
			}, 2000);
		} else if (historyKey) {
			showMessage(historyKey, messageId);
		}
	}
	// Extract URLs from message text
	function isYouTubeQueueChannel(channelId: string): boolean {
		const channel = $channels.find((ch) => ch.id === channelId);
		return Boolean(channel?.watchQueueEnabled);
	}

	function parseRoleGateText(text: string): { title: string; description: string } {
		const normalized = (text || '').trim();
		if (!normalized) return { title: get(_)('messages.role_gate.title'), description: '' };
		const [firstLine, ...rest] = normalized.split('\n');
		return {
			title: firstLine.trim() || get(_)('messages.role_gate.title'),
			description: rest.join('\n').trim()
		};
	}

	function isLocalDirectionsMessage(message: Message): boolean {
		return message.userId === 'local-directions' && message.localCard?.kind === 'directions';
	}

	function getDirectionsMeta(message: Message) {
		return message.localCard?.kind === 'directions' ? message.localCard : null;
	}

	function formatDirectionsExpiry(expiresAt?: number): string {
		if (!expiresAt) return get(_)('msgl.temporary');
		const remainingMs = Math.max(0, expiresAt - Date.now());
		const remainingMinutes = Math.max(1, Math.ceil(remainingMs / 60000));
		return get(_)('msgl.temp_expires', { values: { n: remainingMinutes } });
	}

	function openDirectionsExternal(url?: string): void {
		if (!browser || !url) return;
		window.open(url, '_blank', 'noopener,noreferrer');
	}

	function openBlendImportSettings(sourcePath: string, fileName: string, message?: Message): void {
		if (blockedForServerReadable('blend', message)) return;
		blendImportSourcePath = sourcePath;
		blendImportFileName = fileName;
		ensureBlendImportSettingsModalLoaded();
		showBlendImportSettings = true;
	}

	async function queueBlendImport(event: CustomEvent<BlendImportSettingsPayload>): Promise<void> {
		if (blendImportSubmitting) return;
		blendImportSubmitting = true;
		try {
			const authToken = getAuthToken();
			const response = await fetch(`${getServerUrl()}/api/plugins/runtime/model-viewer/blend/jobs`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
				},
				credentials: 'include',
				body: JSON.stringify({
					channelId: activeChannelId,
					...event.detail
				})
			});
			const payload = await response.json().catch(() => ({}));
			if (!response.ok || payload?.success === false) {
				throw new Error(payload?.error || get(_)('msgl.queue_failed_status', { values: { status: response.status } }));
			}
			showToast(
				payload?.job?.id
					? get(_)('messages.blend.queued_with_id', { values: { id: payload.job.id } })
					: get(_)('messages.blend.queued'),
				'info'
			);
			showBlendImportSettings = false;
		} catch (error) {
			console.error('Queueing the blend import failed:', error);
			showToast(get(_)('messages.blend.queue_failed'), 'error');
		} finally {
			blendImportSubmitting = false;
		}
	}
	// Mobile long-press message actions
	let mobileActionsMessageId: string | null = null;

	onMount(watchStickerSound);
	onMount(() => {
		void loadPlaceRegistry();
		scheduleWickTick();
		deletionCountdownMode = readDeletionCountdownModeFromDom();
		const root = document.documentElement;
		const observer = new MutationObserver(() => {
			deletionCountdownMode = readDeletionCountdownModeFromDom();
			if (deletionCountdownMode !== 'live') {
				nowMs = Date.now();
			}
		});
		observer.observe(root, {
			attributes: true,
			attributeFilter: ['data-deletion-countdown-mode']
		});

		const timer = window.setInterval(() => {
			const now = Date.now();
			let hasVisibleCountdown = false;
			if (deletionCountdownMode === 'live') {
				for (const message of messages) {
					const deadline = getMessageDeletionDeadline(message);
					if (deadline !== null && deadline > now && deadline - now <= DELETION_COUNTDOWN_VISIBILITY_WINDOW_MS) {
						hasVisibleCountdown = true;
					break;
					}
				}
			}
			if (retentionClockShouldTick(deletionCountdownMode, now, earliestPendingDeadline, hasVisibleCountdown)) {
				nowMs = now;
			}
		}, 1000);
		return () => {
			clearBurstAnimationReset();
			clearTimeout(wickTimer);
			observer.disconnect();
			window.clearInterval(timer);
		};
	});

	onDestroy(() => {
		clearBurstAnimationReset();
	});

	function handleMessageLongPress(event: TouchEvent, message: Message) {
		mobileActionsMessageId = message.id;
	}

	function dismissMobileActions() {
		mobileActionsMessageId = null;
	}

	let enlargedImage: string | null = null;
	let enlargedVideo: string | null = null;
	let currentImageGallery: string[] = [];

	function enlargeImage(imageUrl: string, gallery: string[] = []) {
		enlargedImage = imageUrl;
		currentImageGallery = gallery.length > 0 ? gallery : [imageUrl];
	}
	/** The name a file was shared under, for the viewer's title. */
	function sharedFileName(url: string): string | null {
		return sharedFile(url)?.fileName ?? null;
	}
	const sharedFileSize = (url: string): number | null => sharedFile(url)?.fileSize ?? null;
	/** Its small copy, if it has one: the list has loaded that already. */
	function sharedSmallCopy(url: string): string | null {
		const file = sharedFile(url);
		return file?.smallCopy && !file.attachmentEncryption ? smallUrl(url) : null;
	}
	function sharedFile(url: string) {
		for (const message of messages) {
			if (message.fileUrl && getFileUrl(message.fileUrl) === url) return message;
			const file = message.files?.find((entry) => entry.fileUrl && getFileUrl(entry.fileUrl) === url);
			if (file) return file;
		}
		return null;
	}
	function closeEnlargedImage() {
		enlargedImage = null;
		currentImageGallery = [];
	}
	function enlargeVideo(videoUrl: string) {
		enlargedVideo = videoUrl;
	}
	function closeEnlargedVideo() {
		enlargedVideo = null;
	}

	function toggleSpoiler(target: HTMLElement, event: MouseEvent): void {
		if (canUseRevealAllSpoilers() && (event.ctrlKey || event.metaKey)) {
			const shouldReveal = !target.classList.contains('revealed');
			const messageContainer = target.closest('.message');
			if (messageContainer) {
				const relatedSpoilers = messageContainer.querySelectorAll<HTMLElement>(
					'.spoiler[data-spoiler="true"]'
				);
				relatedSpoilers.forEach((item) => item.classList.toggle('revealed', shouldReveal));
			} else {
				target.classList.toggle('revealed', shouldReveal);
			}
			return;
		}

		target.classList.toggle('revealed');
	}

	function handleCapturedSpoilerClick(event: MouseEvent): void {
		const target = event.target as HTMLElement | null;
		if (!target) return;
		const spoiler = target.closest('.spoiler[data-spoiler="true"]');
		if (!(spoiler instanceof HTMLElement)) return;
		const revealAll = canUseRevealAllSpoilers() && (event.ctrlKey || event.metaKey);
		if (spoilerKeepsClick(spoiler, revealAll)) return;
		toggleSpoiler(spoiler, event);
		event.preventDefault();
		event.stopPropagation();
	}

	// Server-side history pagination state
	let hasMoreServerHistory = false;
	let isLoadingServerHistory = false;
	let visibleMessages: Message[] = [];
	let visibleMessageStart = 0;
	// 2026-08-27 regression fix: the render-window block below cached the
	// expiry-filtered list (lastFilteredMessages) and skipped recompute on
	// every pass where no ephemeral deadline had expired. In channels with
	// no ephemeral messages that meant `visibleMessages` NEVER picked up
	// newly sent/received messages until a channel switch forced a
	// recompute — "send a message, see nothing, switch channels and back"
	// (wabi.chat report). The deadline check is only a nowMs-tick
	// optimization; a new `messages` array reference must ALWAYS re-filter.
	let lastRenderSourceMessages: Message[] | null = null;

	$: {
		hasMoreServerHistory = (historyKey && $channelHasMoreHistory[historyKey]) || false; // Hidden until server confirms
		isLoadingServerHistory = $channelHistoryLoading[historyKey] || false;
	}
	$: if (lastChannelForRenderWindow !== activeChannelId) {
		lastChannelForRenderWindow = activeChannelId;
		messageRenderLimit = MESSAGE_RENDER_BATCH;
		lastObservedMessageCount = messages.length;
		lastObservedLastMessageId = latestStored(messages)?.id ?? null;
		burstArrivalTimestamps = [];
		burstAnimationSuppressed = false;
		clearBurstAnimationReset();
	}
	$: {
		const latestMessageId = latestStored(messages)?.id ?? null;
		if (
			lastObservedLastMessageId !== null &&
			latestMessageId !== null &&
			latestMessageId !== lastObservedLastMessageId &&
			messages.length >= lastObservedMessageCount
		) {
			recordMessageBurst(Math.max(1, Math.min(messages.length - lastObservedMessageCount, 12)));
		}
		lastObservedMessageCount = messages.length;
		lastObservedLastMessageId = latestMessageId;
	}
	$: {
		// The rows are a bounded part of the room (historyWindow.ts), so all of them are drawn. Search
		// results can be longer than that, and a live chat keeps what it has: those show the last ones first.
		const boundedLimit = historyKey && !onShowResult && messages.length <= WINDOW_ROWS + 2 * WINDOW_SLACK ? messages.length
			: Math.max(messageRenderLimit, MESSAGE_RENDER_BATCH);
		messageRenderLimit = Math.max(boundedLimit, MESSAGE_RENDER_BATCH);
		visibleMessageStart = Math.max(0, messages.length - boundedLimit);
		const policyChanged = retentionEpochs !== lastRenderRetentionEpochs || activeChannelId !== lastRenderChannelId;
		const messagesReplaced = messages !== lastRenderSourceMessages;
		if (messagesReplaced || policyChanged) nowMs = Date.now();
		// t_28bc75b1: expiry filtering only needs re-evaluation when a message
		// has actually crossed its deadline — not on every nowMs tick. Track
		// the earliest pending deadline; if none is due yet, reuse the previous
		// filtered list and skip straight to slice.
		// t_14d68056: no render-path dedupe pass — socket ingest
		// (dedupeMessagesKeepOrder + isSameMessageRow merge) guarantees row
		// uniqueness; the keyed {#each} below is the final backstop.
		const expiredSinceLastPass =
			earliestPendingDeadline !== null && nowMs >= earliestPendingDeadline;
		if (!messagesReplaced && !policyChanged && !expiredSinceLastPass && lastFilteredMessages !== null) {
			visibleMessages = lastFilteredMessages.slice(visibleMessageStart);
		} else {
			lastRenderSourceMessages = messages;
			lastRenderRetentionEpochs = retentionEpochs;
			lastRenderChannelId = activeChannelId;
			const filtered: Message[] = [];
			let earliest: number | null = null;
			for (const message of messages) {
				const deadline = getMessageDeletionDeadline(message);
				if (deadline === null || deadline > nowMs) {
					filtered.push(message);
					if (deadline !== null && (earliest === null || deadline < earliest)) {
						earliest = deadline;
					}
				}
			}
			earliestPendingDeadline = earliest;
			lastFilteredMessages = filtered;
			visibleMessages = filtered.slice(visibleMessageStart);
		}
	}

	const keysOfRows = createMessageRowKeys();
	$: rowKeys = keysOfRows(visibleMessages);

	// Day rules, the unread rule and grouping for the rows actually drawn (§7.17, streamMarks.ts).
	// They render inside the keyed #each below; keys are untouched.
	// Messages out of sight, earlier or later: what happened then would pile up at that end.
	$: olderOutOfSight = visibleMessageStart > 0 || hasMoreServerHistory;
	$: entrySlots = placeEntries(projectCards.cards, projectNews, visibleMessages.map((message) => Number(message.timestamp)), olderOutOfSight, $channelHasNewerHistory[historyKey] ?? false);
	let streamMarks: StreamMark[] = [];
	$: streamMarks = computeStreamMarks(visibleMessages, {
		isRendered: (message) => {
			void $chatFilterStore;
			return isRenderableMessage(message as Message) && !getFilteredIncomingMessage(message as Message).hidden;
		},
		firstUnreadId: firstUnreadMessageId,
		breakBefore: (index) => entrySlots[index]?.length > 0,
		locale: $currentLocale,
		words: { today: $_('messages.day_today'), yesterday: $_('messages.day_yesterday') }
	});

	// Drawn after the message before them, in its block: the next message then leaves them alone.
	$: entriesBefore = entrySlots.map((entries, index) => splitAtDay(entries, streamMarks[index]?.day?.key));

	// Start of the conversation: the channel's name and description over its first message.
	$: streamChannelName = activeMessageChannel?.name || '';
	$: streamChannelTopic = (activeMessageChannel?.topic || activeMessageChannel?.description || '').trim();

	// The rows sit in .ml-stream. Inside a pane (ChatMessagesPane) it has no box of its own; a
	// host without one (the Alt-click glance preview) gets the pane from it, so the row grammar in
	// styles/stream.css applies there too.
	let standaloneStream = false;
	function attachStreamList(node: HTMLElement) {
		standaloneStream = !node.parentElement?.closest('.messages-pane');
		return {};
	}

	// Jump to latest (§8.3): only a channel's scroller gets the pill and the floating day (the DM
	// views draw their own pill). Counts rows that arrive while the reader is up in the history. Phones keep
	// Chat.svelte's own jump control there, so the pill stays off in the phone shell (one control).
	const JUMP_DISTANCE_PX = 240;
	let streamScroller: HTMLElement | null = null;
	let inChannel = false;
	let awayFromLatest = false;
	let unseenCount = 0;
	let lastSeenLatestKey = '';
	let lastSeenCount = 0;
	/** The room goes on below the last row drawn. */
	let goesOn = false;
	let wentOn = false;
	$: goesOn = ($channelHasNewerHistory[historyKey] ?? false);
	$: if (goesOn) awayFromLatest = true;
	function messageKeyOf(message: Message | undefined): string {
		if (!message) return '';
		return (message.id && !String(message.id).startsWith('optimistic:') ? message.id : '') || message.clientMessageId || message.id || message.clientNonce || '';
	}
	function readStreamScroll(): void {
		if (!streamScroller) return;
		awayFromLatest = !isNearMessageBottom(streamScroller, JUMP_DISTANCE_PX) || goesOn;
		if (!awayFromLatest) unseenCount = 0;
		readFloatingDay();
	}

	// The day you are reading stays named at the top of the stream (§7.17): once a day's rule has
	// scrolled away, a copy floats at the top until the next day's own rule reaches it.
	type FloatingDay = { relative: string; date: string; full: string };
	let floatingDay: FloatingDay | null = null;
	let floatingDayFrame = 0;
	function readFloatingDay(): void {
		if (!streamScroller || !inChannel || floatingDayFrame) return;
		floatingDayFrame = requestAnimationFrame(() => {
			floatingDayFrame = 0;
			const scroller = streamScroller;
			if (!scroller) return;
			const top = scroller.getBoundingClientRect().top;
			let current: HTMLElement | null = null;
			let nextTop = Number.POSITIVE_INFINITY;
			for (const rule of scroller.querySelectorAll<HTMLElement>('.stream-day[data-day-key]')) {
				const box = rule.getBoundingClientRect();
				if (box.top < top) current = rule;
				else {
					nextTop = box.top - top;
					break;
				}
			}
			// Float only while at least a line of that day still shows between the float and the
			// next day's own rule; otherwise the two rules would stack.
			const height = (current?.offsetHeight ?? 0) + 24;
			const next =
				current && nextTop >= height
					? { relative: current.dataset.dayRel ?? '', date: current.dataset.dayDate ?? '', full: current.dataset.dayFull ?? '' }
					: null;
			if (next?.full !== floatingDay?.full || next?.relative !== floatingDay?.relative) floatingDay = next;
		});
	}
	$: if (streamMarks && streamScroller) readFloatingDay();
	function attachStreamScroller(node: HTMLElement) {
		const scroller = node.closest<HTMLElement>('.messages, .dm-messages, .dm-conversation-messages');
		if (!scroller) return {};
		inChannel = scroller.matches('.messages');
		streamScroller = scroller;
		const onScroll = () => readStreamScroll();
		scroller.addEventListener('scroll', onScroll, { passive: true });
		readStreamScroll();
		return {
			destroy() {
				if (floatingDayFrame) cancelAnimationFrame(floatingDayFrame);
				floatingDayFrame = 0;
				scroller.removeEventListener('scroll', onScroll);
				if (streamScroller === scroller) streamScroller = null;
			}
		};
	}
	$: {
		const latestKey = messageKeyOf(latestStored(messages));
		if (latestKey !== lastSeenLatestKey) {
			// Pages loaded on the way down are not new messages.
			if (lastSeenLatestKey && awayFromLatest && messages.length > lastSeenCount && !goesOn && !wentOn) {
				unseenCount += messages.length - lastSeenCount;
			}
			lastSeenLatestKey = latestKey;
		}
		lastSeenCount = messages.length;
		wentOn = goesOn;
	}
	$: newBelow = unseenCount + ($channelMissedMessages[historyKey] || 0);
	function jumpToLatest(): void {
		if (!streamScroller) return;
		if (goesOn) { unseenCount = 0; loadLatestHistory(historyKey); return; }
		const reduce =
			document.documentElement.dataset.motion === 'reduce' ||
			window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
		streamScroller.scrollTo({ top: streamScroller.scrollHeight, behavior: reduce ? 'auto' : 'smooth' });
		unseenCount = 0;
	}

	// Reading back, in words: what is loading, and that the beginning is reached.
	$: historyFailure = $channelHistoryFailed[historyKey];
	let historyNews = '';
	let wasLoadingHistory = false;
	let newsChannelId = '';
	$: {
		if (newsChannelId !== activeChannelId) { newsChannelId = activeChannelId; historyNews = ''; wasLoadingHistory = false; }
		if (awayFromLatest && isLoadingServerHistory) historyNews = $_('messages.pagination.loading');
		else if (wasLoadingHistory) historyNews = historyFailure ? '' : hasMoreServerHistory ? $_('messages.pagination.loaded') : $_('messages.pagination.beginning');
		wasLoadingHistory = Boolean(historyNews) && isLoadingServerHistory;
	}
	/** The button that loads is gone once the beginning is there: the focus goes on to that. */
	let olderButton: HTMLButtonElement | null = null;
	let streamStart: HTMLElement | null = null;
	let olderHadFocus = false;
	// More than one update can pass while the one is taken away and the other appears.
	beforeUpdate(() => { if (olderButton?.isConnected) olderHadFocus = document.activeElement === olderButton; });
	afterUpdate(() => {
		if (!olderHadFocus || !streamStart || olderButton?.isConnected) return;
		olderHadFocus = false;
		if (document.activeElement === document.body) streamStart.focus({ preventScroll: true });
	});

	function handleLoadMore() {
		if (!activeChannelId) return;
		if (visibleMessageStart > 0) {
			messageRenderLimit += MESSAGE_RENDER_BATCH;
			return;
		}
		// Prefer server-side history loading
		// Pressed by keyboard it may be far above what is on screen: go there, or nothing seems to happen.
		olderButton?.scrollIntoView({ block: 'nearest' });
		if (historyFailure === 'before') retryHistory(historyKey);
		else if (hasMoreServerHistory && !isLoadingServerHistory) {
			loadOlderHistory(historyKey);
		}
	}
</script>

<!-- Window-level keyboard listener for image navigation handled by ImageLightbox -->
<svelte:window
	on:click={dismissMobileActions}
	on:click|capture={handleCapturedSpoilerClick}
	on:keydown={handleDeletionModeKeydown}
/>

<div class="ml-stream" class:messages-pane={standaloneStream} use:attachStreamList>
{#if canUseDeletionMode && deletionModeEnabled}
	<div class="moderation-delete-toolbar" role="region" aria-label={$_('msgl.deletion_active')}>
		<span class="w-dot w-dot--danger" aria-hidden="true"></span>
		<span class="moderation-delete-hint">{$_('msgl.deletion_hint')}</span>
		<button type="button" class="w-btn w-btn--sm" on:click={endDeletionMode}>{$_('msgl.exit_deletion')}</button>
	</div>
{/if}

<!-- The day being read, kept at the top of the stream once its own rule has scrolled away. -->
<div class="stream-float" aria-hidden="true">
	{#if floatingDay}
		<div class="stream-day stream-day--float">
			<span class="stream-day__label">{#if floatingDay.relative}<span class="stream-day__rel">{floatingDay.relative}</span>{' · '}{/if}{floatingDay.date}</span>
		</div>
	{/if}
</div>

<!-- Top of the stream: a quiet "Load older" (skeleton rows while it loads), or the start of the
     channel. Either one takes the free space above, so a short conversation sits on the composer. -->
{#if historyKey}<span class="sr-only" role="status">{historyNews}</span>{/if}
{#if olderOutOfSight}
	<!-- One height in every state, so that nothing moves when loading starts. -->
	<div class="stream-older">
		<div class="stream-older__action" role={historyFailure === 'before' ? 'alert' : undefined}>
			{#if historyFailure === 'before'}<span class="stream-older__failed">{$_('messages.pagination.failed_older')}</span>{/if}
			<button bind:this={olderButton} type="button" class="load-more-btn w-btn w-btn--quiet w-btn--sm" aria-disabled={isLoadingServerHistory} aria-busy={isLoadingServerHistory} on:click={handleLoadMore}>
				{isLoadingServerHistory ? $_('messages.pagination.loading') : historyFailure === 'before' ? $_('messages.pagination.try_again') : visibleMessageStart > 0 ? $_('messages.pagination.show_older_loaded') : $_('messages.pagination.load_older')}
			</button>
		</div>
	</div>
{:else if messages.length > 0 && historyKey && $channelHasMoreHistory[historyKey] === undefined}
	<!-- The server has not said yet whether the room begins here. -->
	<div class="stream-older"></div>
{:else if messages.length > 0}
	<div class="stream-start" bind:this={streamStart} tabindex="-1">
		{#if streamChannelName && !activeChannelIsPrivateConversation}
			<p class="stream-start__kicker">{$_('messages.start_of', { values: { channel: streamChannelName } })}</p>
			<h2 class="stream-start__title"><span class="stream-start__hash" aria-hidden="true">#</span>{streamChannelName}</h2>
			{#if streamChannelTopic}<p class="stream-start__desc">{streamChannelTopic}</p>{/if}
		{:else}
			<p class="stream-start__kicker">{$_('messages.pagination.beginning')}</p>
		{/if}
	</div>
{/if}

{#if entriesBefore[0]?.above.length}<StreamEntries entries={entriesBefore[0].above} cards={projectCards} news={projectNews} channelId={activeChannelId} />{/if}
{#each visibleMessages as message, localIndex (rowKeys[localIndex])}
	{@const mark = streamMarks[localIndex]}
	{@const author = getUserByMessageAuthor(message)}
	{@const displayUsername = getMessageDisplayUsername(message, author)}
	{@const replyToMsg = getReplyToMessage(message.replyTo)}
	{@const groupedWithPrevious = mark?.groupedWithPrevious ?? false}
	{@const groupedWithNext = mark?.groupedWithNext ?? false}
	{@const ownMessage = isOwnMessage(message)}
	{@const deletionLabel = getMessageDeletionLabel(message)}
	{@const retentionLife = getMessageLife(message, wickNow)}
	{@const translatedText = translatedMessages[message.id]}
	{@const translationLoading = translatingMessageIds.has(message.id)}
	{@const translationSourceLang = translationSourceLangs[message.id]}
	{@const translationError = translationErrors[message.id]}
		{@const filteredMessage = getFilteredIncomingMessage(message)}
	{@const hideByFilter = filteredMessage.hidden}
		<!-- A message still being decrypted has no text to show yet: never the raw envelope. -->
		{@const messageText = isE2eeEnvelopeText(filteredMessage.text) ? '' : filteredMessage.text}
		{@const shouldAnimateMessage = !burstAnimationSuppressed && visibleMessages.length - localIndex <= ($animationPassStore.level === 'full' ? 48 : 24)}
		{@const quickReactionEmojis = getQuickReactionEmojis(message)}

	{@const under = entriesBefore[localIndex]?.under ?? []}
	{@const next = entriesBefore[localIndex + 1]?.above ?? []}
	{#if !hideByFilter}
		<!-- Day rule and unread rule: drawn inside this keyed block, never as rows of their own -->
		{#if mark?.day}
			<div
				class="stream-day"
				role="separator"
				aria-label={mark.day.full}
				data-day-key={mark.day.key}
				data-day-rel={mark.day.relative ?? ''}
				data-day-date={mark.day.date}
				data-day-full={mark.day.full}
			>
				<span class="stream-day__label">{#if mark.day.relative}<span class="stream-day__rel">{mark.day.relative}</span>{' · '}{/if}{mark.day.date}</span>
			</div>
		{/if}
		{#if under.length}<StreamEntries entries={under} cards={projectCards} news={projectNews} channelId={activeChannelId} />{/if}
		{#if mark?.unread}
			<div class="stream-new new-messages-divider" role="separator" aria-label={$_('messages.new_messages_label')}>
				<span class="stream-new__kicker" aria-hidden="true">{$_('messages.new_kicker')}</span>
			</div>
		{/if}

		<MessageItem
			{message}
			messageDomId={messageDomScope ? `message-${messageDomScope}-${message.id}` : `message-${message.id}`}
			{author}
			{displayUsername}
			replyToMsg={replyToMsg}
			{groupedWithPrevious}
			{groupedWithNext}
			{ownMessage}
			{deletionLabel}
			{retentionLife}
			{translatedText}
			{translationLoading}
			{translationSourceLang}
			{translationError}
			{filteredMessage}
			{shouldAnimateMessage}
			{quickReactionEmojis}
			{canReact}
			canPin={$canPinIn(activeChannelId, message)}
			canEdit={roomLimits.canEdit}
			canRespond={roomLimits.canRespond}
			isPersonalPinned={isPersonalPinnedMessage(message.id)}
			{messageAnimation}
			{gifCaptionStyleClass}
			deletionCountdownMode={deletionCountdownMode}
			currentChannel={activeChannelId}
			displayEnhancementSettingsStore={$displayEnhancementSettingsStore}
			chatFilterStore={$chatFilterStore}
			quickReactionSettingsStore={$quickReactionSettingsStore}
			roleDefinitions={$roleDefinitions}
			channels={$channels}
			currentUser={$currentUser}
			users={$users as any[]}
			emojis={$emojis}
			personalPinnedMessageIdSet={personalPinnedMessageIdSet}
			editingMessageId={editingMessageId}
			editText={editText}
			refusedEdit={$refusedEdits[message.id]}
			onEditAgain={editAgain}
			mobileActionsMessageId={mobileActionsMessageId}
			{nowMs}
			albumAnnouncementUploadName={albumAnnouncementUploadName}
			highlightedMessageId={highlightedMessageId}
				messageText={messageText}
				deletionModeEnabled={deletionModeEnabled}
				canDeleteInDeletionMode={canDeleteMessage(message)}
				deletionModeDeleting={deletionModeDeletingIds.has(message.id)}
				onDeletionModeDelete={deleteFromDeletionMode}
				LinkPreviewComponent={LinkPreviewComponent}
			ensureLinkPreviewLoaded={ensureLinkPreviewLoaded}
			onReply={handleReply}
			onQuickMention={handleQuickMention}
			onForward={handleForwardFromBar}
			onContextMenu={handleContextMenu}
			onLongPress={handleMessageLongPress}
			onOpenReactionPicker={openReactionPicker}
			onQuickReact={quickReactToMessage}
			onToggleReaction={toggleReaction}
			onJumpToMessage={jumpToMessage}
			onSaveEdit={saveEdit}
			onCancelEdit={cancelEdit}
			onEnlargeImage={enlargeImage}
			onEnlargeVideo={enlargeVideo}
			onImageContextMenu={handleImageContextMenu}
			onDownloadAttachment={downloadAttachment}
			onOpenBlendImportSettings={openBlendImportSettings}
			onOpenMapPanel={openMapPanel}
			onOpenFullMapTab={openFullMapTab}
			onOpenPreferredMapSurface={openPreferredMapSurface}
			onOpenDirectionsExternal={openDirectionsExternal}
			onTriggerAlbumUpload={triggerAlbumAnnouncementUpload}
			onHandleAlbumActivate={handleAlbumAnnouncementActivate}
			onOpenAlbumPanel={openAlbumPanel}
			onOpenAlbumPreview={openAlbumAnnouncementPreview}
			onAlbumUploadChange={handleAlbumAnnouncementUploadChange}
			onTogglePersonalPin={handleTogglePersonalPin}
			onHandleUtilityPinToggle={handleUtilityPinToggle}
			onHandleUtilityEdit={handleUtilityEdit}
			onHandleMarkdownContentClick={handleMarkdownContentClick}
			onToggleSpoiler={toggleSpoiler}
			onCapturedSpoilerClick={handleCapturedSpoilerClick}
			onHandleUsernameClick={handleUsernameClick}
			onHandleUsernameContextMenu={handleUsernameContextMenu}
			onHandleAlbumAnnouncementKeydown={handleAlbumAnnouncementKeydown}
			quoteCanLoad={Boolean(historyKey)}
		/>
		{#if onShowResult}
			<div class="stream-older__action stream-older__action--result">
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={() => onShowResult?.(message.id)}>{$_('messages.jump.show_in_room')}<span class="sr-only">: {displayUsername}, {messageText.slice(0, 60)}</span></button>
			</div>
		{/if}
	{/if}
	{#if next.length}<StreamEntries entries={next} cards={projectCards} news={projectNews} channelId={activeChannelId} />{/if}
{/each}

{#if (goesOn || historyFailure === 'after' || historyFailure === 'latest') && !onShowResult}
	{@const failed = historyFailure === 'after' || historyFailure === 'latest'}
	<div class="stream-older stream-older--newer">
		<div class="stream-older__action" role={failed ? 'alert' : undefined}>
			{#if failed}<span class="stream-older__failed">{$_('messages.pagination.failed_newer')}</span>{/if}
			<button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-disabled={isLoadingServerHistory} aria-busy={isLoadingServerHistory} on:click={() => failed ? retryHistory(historyKey) : loadNewerHistory(historyKey)}>
				{isLoadingServerHistory ? $_('messages.pagination.loading') : failed ? $_('messages.pagination.try_again') : $_('messages.pagination.load_newer')}
			</button>
		</div>
	</div>
{/if}

<div class="stream-jump" use:attachStreamScroller>
	{#if inChannel && awayFromLatest && visibleMessages.length > 0 && !$isMobile}
		<button
			type="button"
			class="stream-jump__btn"
			aria-label={newBelow > 0 ? $_('messages.jump_latest_label', { values: { count: newBelow } }) : $_('messages.jump_latest')}
			on:click={jumpToLatest}
		>
			<span>{newBelow > 0 ? $_('messages.jump_latest_new', { values: { count: newBelow } }) : $_('messages.jump_latest')}</span>
			<Icon name="chevDown" size={16} />
		</button>
	{/if}
</div>
</div>

<input
	bind:this={albumAnnouncementUploadInput}
	type="file"
	accept="image/*,video/*,audio/*,.zip,.pdf,.txt,.md"
	multiple
	class="album-announcement-upload-input"
	on:change={handleAlbumAnnouncementUploadChange}
/>

<MessageListOverlays
	bind:showUserPopout
	bind:popoutUser
	{popoutAnchorElement}
	bind:popoutIsOwnProfile
	bind:showReactionPicker
	bind:reactionPickerX
	bind:reactionPickerY
	bind:contextMenuVisible
	bind:showForwardDialog
	bind:forwardMessage
	bind:showDeleteConfirm
	bind:showBlendImportSettings
	bind:enlargedImage
	bind:enlargedVideo
	{UserPopoutComponent}
	{EmojiPickerComponent}
	{BlendImportSettingsModalComponent}
	{contextMenuMessage}
	{contextMenuKeepReason}
	reportChannelId={activeChannelId}
	{contextMenuX}
	{contextMenuY}
	{messageToDelete}
	{blendImportSourcePath}
	{blendImportFileName}
	{blendImportSubmitting}
	{currentImageGallery}
	{sharedFileName}
	{sharedSmallCopy}
	{sharedFileSize}
	quickMentionEnabled={$displayEnhancementSettingsStore.quickMentionEnabled}
	personalPinsEnabled={$displayEnhancementSettingsStore.personalPinsEnabled}
	{isOwnMessage}
	{canDeleteMessage}
	{isPersonalPinnedMessage}
	{getDeleteConfirmMessage}
	handleOpenFullProfile={(event) => {
		if (event.detail?.isOwnProfile) {
			dispatch('openSettings');
		}
	}}
	{handleReactionSelect}
	{closeReactionPicker}
	canEdit={roomLimits.canEdit}
	canRespond={roomLimits.canRespond}
	handlePromoteToLore={canPromoteToLore && roomLimits.canPromote ? handlePromoteToLore : undefined}
	handleRoleReactions={canSetRoleReactions ? handleRoleReactions : undefined}
	{handleEdit}
	{handleDelete}
	handlePin={contextMenuMessage && $canPinIn(activeChannelId, contextMenuMessage) ? handlePin : undefined}
	{handleReply}
	{handleQuickMention}
	{handleTogglePersonalPin}
	{handleDownload}
	handleAddToAlbum={roomLimits.canPromote ? handleAddToAlbum : undefined}
	{handleAddToGallery}
	albumsAgreed={roomAlbumsOpen}
	{handleCopyQuote}
	{handleCopyMessageLink}
	{handleForward}
	handleAddReaction={canReact ? handleAddReaction : undefined}
	{handleTranslate}
	{confirmDeleteMessage}
	{queueBlendImport}
	{closeEnlargedImage}
	{closeEnlargedVideo}
/>

<LorePromoteModal
	open={showPromoteModal}
	message={promoteModalMessage}
	channelId={activeChannelId}
	onClose={() => (showPromoteModal = false)}
/>

<ReactionRolesDialog
	visible={roleReactionsMessageId !== null}
	messageId={roleReactionsMessageId}
	channelId={roleReactionsChannelId}
	onClose={() => (roleReactionsMessageId = null)}
/>

<AddToGalleryDialog
	visible={galleryTargetMessage !== null}
	galleries={galleryChoices}
	busy={addToGalleryBusy}
	privateSource={galleryTargetPrivate}
	onChoose={(gallery) => void sendToGallery(gallery)}
	onClose={closeAddToGallery}
/>

<style>
	/* It stays in sight: every click on a message deletes while it is there. */
	.moderation-delete-toolbar {
		position: sticky;
		top: 8px;
		z-index: 5;
		display: flex;
		align-items: center;
		gap: 10px;
		width: fit-content;
		margin: 8px var(--w-gutter);
		padding: 6px 6px 6px 12px;
		border: var(--w-bw) solid color-mix(in srgb, var(--w-danger) 45%, transparent);
		border-radius: var(--radius-md);
		background: color-mix(in srgb, var(--w-danger) 7%, var(--w-bg));
		color: var(--w-text);
		font: var(--w-t-small);
	}
	.moderation-delete-hint {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
</style>
