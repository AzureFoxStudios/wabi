<script lang="ts">
	import { VoiceTimeoutError } from '$lib/voiceTimeout';
	import { openGlance } from '$lib/glance';
	import { inkLogo } from '$lib/actions/inkLogo';
	import { createEventDispatcher, onDestroy, onMount, tick, type Component } from 'svelte';
	import { confirmLeaveWhileRecording } from '$lib/callRecording';
	import { fly, slide } from 'svelte/transition';
	import { flip } from 'svelte/animate';
	import { cubicOut } from 'svelte/easing';
	import { get } from 'svelte/store';
	import { brandName } from '$lib/branding';
	import {
		channels,
		currentChannel,
		deleteChannel,
		markMessagesAsRead,
		markChannelAsRead,
		updateChannelSettings,
		channelUnreadCounts,
		channelMessages,
		joinChannel,
		activeVoiceChannel as socketActiveVoiceChannel,
		currentUser,
		voiceChannelMembers,
		joinVoiceChannel,
		leaveVoiceChannel,
		subscribeVoiceChannel,
		unsubscribeVoiceChannel,
		setVoiceTransmitMode,
		createBreakoutRooms,
		closeBreakoutRooms,
		moveUserToVoiceChannel,
		kickVoiceMember,
		users,
		serverMembers,
		pinChannel,
		unpinChannel,
		reorderChannels
	} from '$lib/socket';
	import { createChannel, deleteChannel as deleteChannelWithOptions } from '$lib/channelStore';
	import { canDeleteCommunityChannel } from '$lib/channelDeletionPolicy';
	import { sharedChannelsOnly } from '$lib/channelReorder';
	import { showToast } from '$lib/toast';
	import { voiceMemberRole, voiceModeratorOutranks } from '$lib/voiceModerationRank';
	import { staffPeerActions } from '$lib/staffPeerActions';
	import { mobileTabQueue } from '$lib/mobileTabQueue';
	import {
		activeVoiceChannel as callActiveVoiceChannel,
		toggleChannelCallPanelFor,
		callMode,
		channelCallPanelOpen,
		listeningVoiceChannels,
		setVoiceTransmitRoutingMode
	} from '$lib/calling';
	import ConfirmDialog from './ConfirmDialog.svelte';
	import BreakoutRoomsModal from './BreakoutRoomsModal.svelte';
	import { longpress } from '$lib/actions/longpress';
	import { inFewWords } from '$lib/inFewWords';
	import PinnedMessagesModal from './PinnedMessagesModal.svelte';
	import UserPopout from './UserPopout.svelte';
	import UnifiedChannelList from './sidebar/UnifiedChannelList.svelte';
	import {
		buildMixedRoot,
		unfoldedRoot,
		withoutEmptyFolders,
		channelNoun,
		communityUnreadIds,
		deleteConfirmCopy, deletedRoomWords,
		holdsProject, roomsBelow,
		dmRowLabel,
		formatBadge,
		formatGlimpseTime,
		resolveDropGap,
		resolveSidebarPlace,
		sidebarWidthTier
	} from './sidebar/channelSidebarHelpers';
	import type { ChannelNoun } from './sidebar/channelSidebarHelpers';
	import type { DragAnchor, DropGap } from './sidebar/channelSidebarHelpers';
	import VoiceUserCard from './sidebar/VoiceUserCard.svelte';
	import ProfileCard from './sidebar/ProfileCard.svelte';
	import CreateChannelForm from './sidebar/CreateChannelForm.svelte';
	import { buildPushChannelRows, notifyAboutRoom, pushChannelsInFolder, roomCanNotify } from '$lib/pwa/pushChannels';
	import ContextMenu, { type MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { canCreateInvites } from '$lib/invitationAsk';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';
	import Menu from '$lib/components/ui/Menu.svelte';
	import { openPalette } from '$lib/jumpPalette';
	import { activeWorkspaceView } from '$lib/workspaceNavigationState';
	import { _ } from '$lib/i18n';
	import type { Channel } from '$lib/socket';
	import { layoutStore } from '$lib/layoutStore';
	import { compactShellTier } from '$lib/layoutStoreStates';
	import { currentSavedServer } from '$lib/savedServers';
	import { getServerUrl, resolveServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { aiCanUse, connectedServerAis } from '$lib/aiConnections';
	import { OPEN_TO_ALL, hasChannelGate } from '$lib/components/sidebar/channelSettingsModel';
	import { canOpenDetachedPanel, openChannelWindow } from '$lib/detachedPanels';
	import { openChannel } from '$lib/channelNavigation';
	import { openChannelFloating, openChannelInDock } from '$lib/channelDockPanels';
	import { isLiveRoom, isTextLikeChannelType } from '$lib/channelTypes';
	import {
		FOLLOW_ALERT_LEVEL_KEYS,
		currentServerFollowedChannels,
		cycleChannelFollowAlertLevel,
		toggleChannelFollow
	} from '$lib/following';
	import { loadPushChannelChoice, pushChannelChoice, switchPushChannels, type PushChannelChoice } from '$lib/pwa/pushChannelChoice';
	import { setWhiteboardSurface } from '$lib/whiteboard/whiteboardSurface';
	import { displayEnhancementSettingsStore } from '$lib/displayEnhancements';
	import { activeServerSettings, toggleServerMutedChannelId } from '$lib/serverSettings';
	import { whiteboardPresence } from '$lib/presenceStore';
	import { hasAddonCapability } from '$lib/addonInventory';
	import type { CreateableChannelType } from '$lib/channelStore';

	const dispatch = createEventDispatcher();
	export let activeView: 'chat' | 'business' | 'screen' | 'following' | 'dm' | 'server' = 'chat';
	export let dmHubTab: 'messages' | 'friends' = 'messages';
	export let friendRequestCount = 0;

	let newChannelName = '';
	let newChannelDescription = '';
	let newChannelType: CreateableChannelType = 'text';
	let newChannelForceSpoiler = false;
	let newChannelNotify = true;
	let newChannelAi = false;
	let newChannelAccess = OPEN_TO_ALL;
	let newChannelAiSpace: 'human' | 'ai' | '' = '';
	/** AIs connected to the whole server, asked anew each time the owner opens the dialog. */
	let connectedAis: string[] = [];
	$: ownerIsCreating = showCreateInput && $currentUser?.highestRole === 'owner';
	$: void refreshConnectedAis(ownerIsCreating);
	let aiAsk = 0;
	async function refreshConnectedAis(wanted: boolean) {
		const ask = ++aiAsk;
		connectedAis = []; newChannelAi = false;
		if (!wanted) return;
		const names = await connectedServerAis(getServerUrl(), getAuthToken());
		if (ask === aiAsk) connectedAis = names;
	}
	let createChannelError = '';
	let creatingChannel = false;
	let showCreateInput = false;
	/** Folder placement for new channels: 'none' | categoryId | '__new__' */
	let createFolderChoice = 'none';
	let createNewFolderName = '';
	/** A6: Asset Storage option only when lore addon is enabled on this server. */
	let loreAvailable = false;
	let serverIdentityImageFailed = false;
	let lastServerIdentityIconUrl: string | null = null;
	let showDeleteConfirm = false;
	let channelToDelete = '';
	let channelToDeleteName = '';
	let channelToDeleteNoun: ChannelNoun = 'channel';
	let channelToDeleteChildCount = 0;
	let channelToDeleteHasProject = false;
	let deletingChannel = false;
	let deleteChannelError = '';
	let showPinnedModal = false;
	let selectedChannelForPinned = '';
	/** A large dialog that few people ever open: it comes with the first press. */
	let ChannelSettingsModal: typeof import('./sidebar/ChannelSettingsModal.svelte').default | null = null;
	let showChannelSettingsModal = false;
	let selectedChannelForSettings: Channel | null = null;
	let glimpseChannelId: string | null = null;
	/** Fixed-position peek box coords (viewport space) — survives sidebar scroll. */
	let glimpsePosition = { x: 0, y: 0 };
	let glimpsePopover: HTMLElement | null = null;

	function openChannelGlimpse(channelId: string, anchorRect: DOMRect) {
		glimpseChannelId = channelId;
		const width = Math.min(320, Math.round(window.innerWidth * 0.56));
		const maxH = Math.min(420, Math.round(window.innerHeight * 0.6));
		// Dock-right sidebars must open leftward or the box goes off-window.
		const flipLeft = get(layoutStore).navDock === 'right';
		const x = flipLeft
			? Math.max(8, anchorRect.left - width - 12)
			: Math.min(anchorRect.right + 12, window.innerWidth - width - 12);
		const y = Math.max(8, Math.min(anchorRect.top - 6, window.innerHeight - maxH - 12));
		glimpsePosition = { x, y };
		// Always re-hydrate: joining the socket room makes the server push a
		// fresh message window into channelMessages (presence.rs
		// on_join_channel), wiping ghosts of messages deleted while we were
		// disconnected — the norm on ephemeral/low-message servers. Cheap,
		// idempotent emit.
		joinChannel(channelId);
	}
	function closeChannelGlimpse() { glimpseChannelId = null; }
	let isTextSectionExpanded = true;
	let collapsedCategories = new Set<string>();
	// Folder collapse state persists per-server across reloads and surface
	// switches. Keyed by server URL under one localStorage entry.
	const FOLDER_COLLAPSE_KEY = 'wabi-sidebar-folders';
	try {
		const rawState = localStorage.getItem(FOLDER_COLLAPSE_KEY);
		if (rawState) {
			const parsed = JSON.parse(rawState) as Record<string, unknown>;
			const ids = parsed[resolveServerUrl().url];
			if (Array.isArray(ids)) {
				collapsedCategories = new Set(ids.filter((id): id is string => typeof id === 'string'));
			}
		}
	} catch {}
	function persistCollapsedCategories() {
		try {
			let all: Record<string, unknown> = {};
			try { all = JSON.parse(localStorage.getItem(FOLDER_COLLAPSE_KEY) || '{}') as Record<string, unknown>; } catch {}
			all[resolveServerUrl().url] = [...collapsedCategories];
			localStorage.setItem(FOLDER_COLLAPSE_KEY, JSON.stringify(all));
		} catch {}
	}
	function toggleCategory(id: string) {
		if (collapsedCategories.has(id)) collapsedCategories.delete(id);
		else collapsedCategories.add(id);
		collapsedCategories = collapsedCategories;
		persistCollapsedCategories();
	}
	let voiceDurationMode: 'off' | 'others' | 'all' = 'off';
	let nowMs = Date.now();
	let voiceDurationTicker: ReturnType<typeof setInterval> | null = null;
	let voicePresenceSince = new Map<string, number>();
	let draggedVoiceMember: { userId: string; channelId: string } | null = null;
	let voiceDropTargetChannelId: string | null = null;

	$: sidebarWidth = $layoutStore.channelSidebarWidth;
	// A real compact rail (spec §8.1): any narrow desktop column renders 40px glyph tiles; a
	// narrow (but not compact) column drops the search keycap. The phone drawer is always full.
	// In the 769–1023px band (§8.13) the shell decides: the 60px rail at rest, the full column
	// while it is open over the stage; the stored width stays the desktop preference.
	$: widthTier = (!$layoutStore.isMobile && $compactShellTier) || sidebarWidthTier(sidebarWidth, $layoutStore.isMobile);
	$: isCompactSidebar = widthTier === 'compact';
	// Exactly one "you are here" entry: Server home, DMs, or the channel (page or context).
	$: sidebarPlace = resolveSidebarPlace(activeView, $activeWorkspaceView);
	$: runtimeActiveVoiceChannelId = $callActiveVoiceChannel?.id || $socketActiveVoiceChannel || null;
	$: connectedVoiceChannelIds = (() => {
		const ids = new Set<string>();
		for (const id of $listeningVoiceChannels) ids.add(id);
		if (runtimeActiveVoiceChannelId) ids.add(runtimeActiveVoiceChannelId);
		return ids;
	})();
	$: primaryVoiceChannelId = runtimeActiveVoiceChannelId || $listeningVoiceChannels[0] || null;
	$: currentServerLabel = $currentSavedServer?.effectiveName || (() => { try { return new URL(resolveServerUrl().url).hostname; } catch { return brandName; } })();
	$: serverIdentityIconUrl = $currentSavedServer?.effectiveIconUrl || null;
	$: if (serverIdentityIconUrl !== lastServerIdentityIconUrl) { lastServerIdentityIconUrl = serverIdentityIconUrl; serverIdentityImageFailed = false; }
	$: followedChannelIds = new Set($currentServerFollowedChannels.map(e => e.channelId));
	$: followedChannelPreferences = new Map($currentServerFollowedChannels.map(e => [e.channelId, e]));
	$: liveWhiteboardChannelIds = new Set(
		Object.entries($whiteboardPresence)
			.filter(([, users]) => Array.isArray(users) && users.length > 0)
			.map(([channelId]) => channelId)
	);

	let contextMenuChannel: Channel | null = null;
	let contextMenuPosition = { x: 0, y: 0 };
	let showContextMenu = false;
	let showOwnProfilePopout = false;
	let ownProfilePopoutAnchor: HTMLElement | null = null;

	function openOwnProfilePopout(event: CustomEvent<{ anchor: HTMLElement | null }>) { if (!$currentUser) return; ownProfilePopoutAnchor = event.detail?.anchor ?? null; showOwnProfilePopout = true; }
	// Read the per-server mute list from the store: isServerChannelMuted() answers once and
	// does not follow a change.
	$: mutedChannelIds = new Set<string>($activeServerSettings.mutedChannelIds ?? []);
	function isChannelLocallyMuted(id: string) { return mutedChannelIds.has(id); }
	/** Muted channels hidden by the "hide muted" setting; the open channel always stays listed. */
	$: hiddenMutedIds = $displayEnhancementSettingsStore.hideMutedCategoriesEnabled
		? new Set([...mutedChannelIds].filter((id) => id !== $currentChannel))
		: new Set<string>();
	function shouldHideChannelFromList(ch: Channel, hidden: Set<string>) { return hidden.has(ch.id); }

	/**
	 * Categories are first-class channels (type === 'category'). The unified
	 * mixed-root list (buildMixedRoot in channelSidebarHelpers) handles all
	 * folder grouping; nothing here needs the old per-type category maps.
	 */

	$: textChannelsAll = $channels.filter(ch => { const t = ch.type as string | undefined; return (!t || t === 'public' || t === 'text' || t === 'announcement' || t === 'live') && t !== 'lore'; }).filter(ch => !shouldHideChannelFromList(ch, hiddenMutedIds));
	$: groupChannels = $channels.filter(ch => ch.type === 'group').filter(ch => !shouldHideChannelFromList(ch, hiddenMutedIds));
	$: allCategories = $channels.filter(ch => (ch.type as string | undefined) === 'category').sort((a, b) => (a.position ?? 999) - (b.position ?? 999));
	$: threadChannels = $channels.filter(ch => ch.type === 'thread_public' || ch.type === 'thread_private').sort((a, b) => (b.threadLastActivityAt || b.createdAt || 0) - (a.threadLastActivityAt || a.createdAt || 0));
	$: threadChannelsByParent = threadChannels.reduce((acc: Record<string, Channel[]>, t) => { const p = t.parentChannelId; if (!p) return acc; (acc[p] ||= []).push(t); return acc; }, {});
	$: allVoiceChannelsAll = $channels.filter(ch => ch.type === 'voice').filter(ch => !shouldHideChannelFromList(ch, hiddenMutedIds));
	$: breakoutChannelsByParent = allVoiceChannelsAll.filter(ch => ch.isBreakout && ch.parentChannelId).reduce((acc: Record<string, Channel[]>, ch) => { const p = ch.parentChannelId!; (acc[p] ||= []).push(ch); return acc; }, {});
	$: Object.values(breakoutChannelsByParent).forEach(r => r.sort((a, b) => (a.breakoutIndex || 0) - (b.breakoutIndex || 0)));
	$: voiceChannels = allVoiceChannelsAll.filter(ch => !ch.isBreakout);
	$: galleryChannelsAll = $channels.filter(ch => ch.type === 'gallery').filter(ch => !shouldHideChannelFromList(ch, hiddenMutedIds));
	// C3: forum/wiki own sections — never mix into text list
	$: forumChannelsAll = $channels.filter(ch => ch.type === 'forum').filter(ch => !shouldHideChannelFromList(ch, hiddenMutedIds));
	$: wikiChannelsAll = $channels.filter(ch => ch.type === 'wiki').filter(ch => !shouldHideChannelFromList(ch, hiddenMutedIds));
	// L2: Asset Storage (lore) — never mix into text list
	$: loreChannelsAll = $channels.filter(ch => { const t = ch.type as string | undefined; return t === 'lore' || (ch as any).asset_storage === true; }).filter(ch => !shouldHideChannelFromList(ch, hiddenMutedIds));
	// Planning channels open the shared Project workspace; personal Planner is separate.
	$: planningChannelsAll = $channels.filter(ch => (ch.type as string | undefined) === 'planning').filter(ch => !shouldHideChannelFromList(ch, hiddenMutedIds));
	// Unified sidebar: ONE pool of every sidebar channel (all types), grouped by
	// category folders that may hold ANY mix of types. Folders are first-class
	// category channels; a channel belongs to a folder when its parentId points at it.
	$: unifiedSidebarChannels = [
		...textChannelsAll,
		...groupChannels,
		...voiceChannels,
		...galleryChannelsAll,
		...forumChannelsAll,
		...wikiChannelsAll,
		...loreChannelsAll,
		...planningChannelsAll,
	].filter(ch => (ch.type as string | undefined) !== 'category');
	$: mixedRootItems = buildMixedRoot($channels, unifiedSidebarChannels);
	$: shownRootItems = canCreateChannel ? mixedRootItems : withoutEmptyFolders(mixedRootItems);
	/** Community channels with unread messages: what CHANNELS › Mark all read clears (never DMs). */
	$: communityUnread = communityUnreadIds($channelUnreadCounts, $channels);
	/** Unread across DM + group DM channels only — badge for Messages hub. */
	$: dmUnreadCount = $channels
		.filter((ch) => ch.type === 'dm' || ch.type === 'group')
		.reduce((sum, ch) => sum + (Number($channelUnreadCounts[ch.id]) || 0), 0);
	let InviteFriend: Component<{ onclose: () => void }> | null = null;
	async function inviteFriend(): Promise<void> {
		try { InviteFriend = (await import('$lib/components/InviteFriend.svelte')).default; }
		catch { showToast($_('owner_reminder.not_loaded'), 'error'); }
	}
	$: canTogglePersistMessages = $currentUser?.highestRole === 'owner';
	$: canManageVoiceSettings = $currentUser?.highestRole === 'owner' || $currentUser?.highestRole === 'admin';
	$: canModerateVoiceMembers = ['owner', 'admin', 'mod'].includes($currentUser?.highestRole || '');
	// Mirrors the backend `is_admin` gate in core/crates/wabi-server/src/api/channels.rs
	// (owner OR configured admin_user_ids OR Admin role). Moderators do NOT pass,
	// so the new-channel affordance must not render for them.
	$: canCreateChannel = $currentUser?.highestRole === 'owner' || $currentUser?.highestRole === 'admin';
	$: {
		const prev = voicePresenceSince; const next = new Map<string, number>(); const at = Date.now();
		const selfId = $currentUser?.dbUserId ? `user-${$currentUser.dbUserId}` : $currentUser?.id || null;
		for (const ch of allVoiceChannelsAll) { for (const m of getVoiceMembers(ch.id)) next.set(`${ch.id}::${m.userId}`, prev.get(`${ch.id}::${m.userId}`) ?? at); if (selfId && isConnectedToVoice(ch.id)) next.set(`${ch.id}::${selfId}`, prev.get(`${ch.id}::${selfId}`) ?? at); }
		voicePresenceSince = next;
	}

	let reduceMotion = false;
	$: sectionSlideParams = reduceMotion ? { duration: 0 } : { duration: 180, easing: cubicOut };
	// Flip is the *settle* confirmation after a commit, collapsed to instant
	// under prefers-reduced-motion. (Filtering moved to the jump palette.)
	$: rootFlipParams = reduceMotion ? { duration: 0 } : { duration: 220, easing: cubicOut };

	onMount(() => {
		if (typeof window !== 'undefined' && window.matchMedia) {
			const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
			reduceMotion = mq.matches;
			const onMotionChange = (event: MediaQueryListEvent) => { reduceMotion = event.matches; };
			mq.addEventListener('change', onMotionChange);
		}
		try { localStorage.setItem('wabi-voice-duration-mode', 'off'); } catch {}
		voiceDurationMode = 'off';
		// Duration labels are off by default — do not start the 1s nowMs ticker
		// until the user enables a duration mode (see setVoiceDurationMode).
		// An unconditional interval re-invalidated the whole channel list every
		// second while nothing rendered the durations.
		const onPtr = (e: PointerEvent) => { if (!glimpseChannelId) return; const t = e.target as HTMLElement | null; if (!t || glimpsePopover?.contains(t) || t.closest('.channel-btn')) return; glimpseChannelId = null; };
		const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && glimpseChannelId) glimpseChannelId = null; };
		// Peek is position:fixed — scrolling anywhere outside detaches it from
		// its anchor row, so those scrolls close it. Scrolls originating inside
		// the popout (its own message list) are exempt so the history can be
		// browsed without dismissing the peek.
		const onScroll = (e: Event) => {
			if (!glimpseChannelId) return;
			const t = e.target as Node | null;
			if (t && glimpsePopover?.contains(t)) return;
			glimpseChannelId = null;
		};
		document.addEventListener('pointerdown', onPtr); document.addEventListener('keydown', onKey); document.addEventListener('scroll', onScroll, true);
		// Whether a new Project can keep files. A negative answer is not cached
		// (see addonInventory), so a flaky first probe runs again.
		refreshLoreCapability();
		// The empty states of the Project page open this form on a Project.
		const onCreateChannelRequest = (e: Event) => {
			const type = (e as CustomEvent).detail?.type as CreateableChannelType | undefined;
			if (!type || type === 'text' || type === 'category') return;
			newChannelType = type === 'planning' && loreAvailable ? 'lore' : type;
			createChannelError = '';
			createFolderChoice = 'none';
			createNewFolderName = '';
			showCreateInput = true;
			// Same re-probe as openCreateForm. The dialog focuses its name field itself.
			void refreshLoreCapability();
		};
		window.addEventListener('wabi:create-channel', onCreateChannelRequest);
		// The settings button of a project page.
		const onChannelSettingsRequest = (e: Event) => {
			const channel = $channels.find((entry) => entry.id === (e as CustomEvent).detail?.channelId);
			if (channel) handleOpenChannelSettings(channel);
		};
		window.addEventListener('wabi:channel-settings', onChannelSettingsRequest);
		return () => { document.removeEventListener('pointerdown', onPtr); document.removeEventListener('keydown', onKey); document.removeEventListener('scroll', onScroll, true); window.removeEventListener('wabi:create-channel', onCreateChannelRequest); window.removeEventListener('wabi:channel-settings', onChannelSettingsRequest); };
	});
	onDestroy(() => {
		if (voiceDurationTicker) { clearInterval(voiceDurationTicker); voiceDurationTicker = null; }
		// A drag in flight during teardown must not leave its rAF loop running.
		clearChannelDragState();
	});

	$: if (activeView === 'chat') markMessagesAsRead();

	function handleChannelClick(id: string) {
		activeView = 'chat';
		glimpseChannelId = null;
		const channel = $channels.find((candidate) => candidate.id === id);
		if (!channel) return;
		mobileTabQueue.closeAllAddonTabs();
		// The middle leaves an open private chat for the channel; one docked on the right stays.
		openChannel(id);
		if ($callMode === 'channel') channelCallPanelOpen.set(false);
		dispatch('close');
	}
	$: glimpseChannel = glimpseChannelId ? ($channels.find((c) => c.id === glimpseChannelId) || null) : null;
	/** What is said in a live room is for those inside: from here there is only its promise. */
	$: glimpseLive = isLiveRoom(glimpseChannel);
	// Store-reactive ($channelMessages auto-subscribes; an imperative get()
	// here would freeze the peek on its first evaluation). Chat order,
	// oldest→newest — the popout opens auto-scrolled to the bottom.
	$: glimpseChannelMessages = glimpseChannelId
		? ($channelMessages[glimpseChannelId] || [])
		: [];
	// Hydrated = server window landed (store key is a real array). Distinguishes
	// "never hydrated" from "genuinely empty" so quiet channels show an honest
	// empty state instead of an eternal spinner.
	$: glimpseHydrated = glimpseChannelId !== null && Array.isArray($channelMessages[glimpseChannelId]);
	let glimpseMessagesEl: HTMLElement | null = null;
	$: if (glimpseChannelId !== null && glimpseChannelMessages.length > 0) {
		void tick().then(() => { if (glimpseMessagesEl) glimpseMessagesEl.scrollTop = glimpseMessagesEl.scrollHeight; });
	}

	/** CHANNELS › Mark all read: the community's channels only; DMs and groups keep their own state. */
	function markCommunityRead() { for (const id of communityUnread) markChannelAsRead(id); }
	/** Unread entries a channel's menu "Mark as read" clears: the channel, or a folder's channels. */
	function unreadIdsFor(ch: Channel, counts: Record<string, number>, rooms: Channel[] = $channels): string[] {
		const ids = (ch.type as string | undefined) === 'category'
			? rooms.filter((item) => item.parentId === ch.id).map((item) => item.id)
			: [ch.id];
		return ids.filter((id) => Number(counts[id]) > 0);
	}
	function markEntriesRead(ids: string[]) { for (const id of ids) markChannelAsRead(id); }
	function openFollowingView() { activeView = 'following'; glimpseChannelId = null; dispatch('close'); }
	function openDmHub() { activeView = 'dm'; glimpseChannelId = null; dispatch('openMessages'); dispatch('close'); }
	function openFriendsHub() { activeView = 'dm'; glimpseChannelId = null; dispatch('openFriends'); dispatch('close'); }
	function openVoiceChannelWhiteboard(id: string, e?: Event) { e?.stopPropagation(); activeView = 'chat'; currentChannel.set(id); setWhiteboardSurface(id, 'whiteboard'); dispatch('close'); }
	function toggleChannelFollowState(id: string, e?: Event) { e?.stopPropagation(); const f = toggleChannelFollow(id); if (!f && glimpseChannelId === id) glimpseChannelId = null; }
	function cycleFollowAlert(id: string, e?: Event) { e?.stopPropagation(); if (!followedChannelIds.has(id)) toggleChannelFollow(id); cycleChannelFollowAlertLevel(id); }
	// Zen peek: Alt-click (incl. middle-click+Alt from the list) is the only
	// trigger — same channel toggles off, otherwise open anchored to the row.
	// Plain click navigates and kills the peek. No hover trigger by design.
	function handleChannelButtonClick(id: string, e: MouseEvent) {
		if (e.altKey) {
			e.preventDefault();
			e.stopPropagation();
			glimpseChannelId = null;
			openGlance({kind: 'channel', channelId: id});
			return;
		}
		glimpseChannelId = null;
		(e.currentTarget as HTMLElement | null)?.blur?.();
		handleChannelClick(id);
	}
	function getVoiceMembers(id: string, members = $voiceChannelMembers) { return members[id] || []; }
	function isConnectedToVoice(id: string) { return connectedVoiceChannelIds.has(id); }
	function isPrimaryVoiceChannel(id: string) { return primaryVoiceChannelId === id; }
	// Discord model (2026-08-27 join, revised 2026-09-07 view contract):
	// 1st click JOINS and stays put (roster in the sidebar, Calls panel
	// peeks); 2nd click on a connected channel TOGGLES the embedded call
	// panel in place — feeds + controls without leaving the channel, and
	// without touching transmit focus. The full Voice dashboard stays
	// reachable via the workspace pill.
	async function handleVoiceChannelClick(id: string, e?: MouseEvent) {
		(e?.currentTarget as HTMLElement | null)?.blur?.();
		if (isConnectedToVoice(id)) { toggleChannelCallPanelFor(id); dispatch('close'); return; }
		try {
			if (runtimeActiveVoiceChannelId) await subscribeVoiceChannel(id);
			else await joinVoiceChannel(id);
		} catch (error) { if (!(error instanceof VoiceTimeoutError)) showToast(error instanceof Error ? error.message : $_('chan_sidebar.err_join_voice'), 'error'); }
	}
	async function handleToggleListenChannel(id: string) {
		if (isPrimaryVoiceChannel(id)) return;
		try {
			if (isConnectedToVoice(id)) await unsubscribeVoiceChannel(id);
			else await subscribeVoiceChannel(id);
		} catch (error) { if (!(error instanceof VoiceTimeoutError)) showToast(error instanceof Error ? error.message : $_('chan_sidebar.err_voice_sub'), 'error'); }
	}
	function handleTransmitModeChange(e: Event) {
		const mode = (e.currentTarget as HTMLSelectElement).value as 'primary' | 'all-listening';
		setVoiceTransmitRoutingMode(mode);
		setVoiceTransmitMode(mode);
	}
	async function handleLeaveVoice() {
		if (!(await confirmLeaveWhileRecording())) return;
		try {
			if (primaryVoiceChannelId) await leaveVoiceChannel(primaryVoiceChannelId);
			else for (const id of connectedVoiceChannelIds) await unsubscribeVoiceChannel(id);
		} catch (error) { showToast(error instanceof Error ? error.message : $_('chan_sidebar.err_leave_voice'), 'error'); }
	}
	function hasBreakoutRooms(id: string) { return (breakoutChannelsByParent[id] || []).length > 0; }
	let showBreakoutModal = false;
	let breakoutTargetChannel: Channel | null = null;
	function handleCreateBreakoutRooms(ch: Channel) { breakoutTargetChannel = ch; showBreakoutModal = true; }
	function confirmCreateBreakoutRooms(roomCount: number, autoAssign: boolean) {
		if (!breakoutTargetChannel) return;
		createBreakoutRooms(breakoutTargetChannel.id, Math.min(20, Math.max(2, Math.round(roomCount))), autoAssign);
		showBreakoutModal = false;
	}
	function handleCloseBreakoutRooms(ch: Channel) { closeBreakoutRooms(ch.id); }
	// Moving or kicking someone else needs a higher rank than theirs, as the server checks.
	// With the owner's "Admins can act on other admins" switch on, an admin also reaches another admin.
	function outranksVoiceMember(uid: string) { return canModerateVoiceMembers && voiceModeratorOutranks($currentUser?.highestRole, voiceMemberRole(uid, $users, $serverMembers), $staffPeerActions.adminsOnAdmins); }
	function canDragVoiceMember(uid: string) { return !!$currentUser && (uid === $currentUser.id || ($currentUser.dbUserId && uid === `user-${$currentUser.dbUserId}`) || outranksVoiceMember(uid)); }
	function canKickVoiceMember(uid: string) { return !!$currentUser && uid !== $currentUser.id && !($currentUser.dbUserId && uid === `user-${$currentUser.dbUserId}`) && outranksVoiceMember(uid); }
	function canMuteVoiceMember(uid: string) { return canManageVoiceSettings && canKickVoiceMember(uid); }
	function handleKickVoiceMember(chId: string, uid: string) { if (!canKickVoiceMember(uid)) return; kickVoiceMember(chId, uid); }
	function handleVoiceMemberDragStart(e: DragEvent, chId: string, uid: string) { if (!canDragVoiceMember(uid)) { e.preventDefault(); return; } draggedVoiceMember = { userId: uid, channelId: chId }; voiceDropTargetChannelId = null; if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', JSON.stringify(draggedVoiceMember)); } }
	function handleVoiceMemberDragEnd() { draggedVoiceMember = null; voiceDropTargetChannelId = null; }
	function handleVoiceChannelDragOver(e: DragEvent, chId: string) { if (!draggedVoiceMember || draggedVoiceMember.channelId === chId) return; e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'; voiceDropTargetChannelId = chId; }
	function handleVoiceChannelDragLeave(chId: string) { if (voiceDropTargetChannelId === chId) voiceDropTargetChannelId = null; }
	function handleVoiceChannelDrop(e: DragEvent, chId: string) { if (!draggedVoiceMember || draggedVoiceMember.channelId === chId) return; e.preventDefault(); e.stopPropagation(); moveUserToVoiceChannel(draggedVoiceMember.userId, chId); draggedVoiceMember = null; voiceDropTargetChannelId = null; }
	function setVoiceDurationMode(mode: 'off' | 'others' | 'all') {
		voiceDurationMode = mode;
		try { localStorage.setItem('wabi-voice-duration-mode', mode); } catch {}
		if (mode === 'off') {
			if (voiceDurationTicker) { clearInterval(voiceDurationTicker); voiceDurationTicker = null; }
		} else if (!voiceDurationTicker) {
			nowMs = Date.now();
			voiceDurationTicker = setInterval(() => { nowMs = Date.now(); }, 1000);
		}
	}

	// ========================================================================
	// DRAG & DROP — single-coordinator model
	// ------------------------------------------------------------------------
	// One dragover listener on .channel-list owns ALL channel/folder targeting.
	// Rows only declare anchors (data-drop-anchor) and report dragstart/end.
	// Benefits over per-row handlers:
	//   • dead zones (voice rosters, threads, padding) resolve to the nearest
	//     gap instead of keeping a stale target or swallowing the drop
	//   • folder interiors support positional inserts (not append-only)
	//   • the insertion line lives in one overlay element that never flickers
	//     across child-boundary dragleave events (Gecko fires these eagerly)
	// Pure geometry lives in resolveDropGap() (channelSidebarHelpers.ts).
	// ========================================================================
	let draggedChannelId: string | null = null;
	/** When dragging a category folder itself (reorder folders, not nest channels). */
	let draggedCategoryId: string | null = null;

	let channelListEl: HTMLElement | null = null;
	/** The CHANNELS section body. Voice rooms sit in it with every other kind, in the root order. */
	let channelSectionEl: HTMLElement | null = null;

	/** Current computed landing gap (drives both the line and the commit). */
	let activeGap: DropGap | null = null;
	/** Insertion-line position in scroll-content coordinates; null hides it. */
	let dropLine: { y: number; x: number } | null = null;
	const ROOT_LINE_X = 4;
	/** Folder children sit 12px in (sidebar.css .category-channels), so their line does too. */
	const FOLDER_LINE_X = 30;

	let dragFrameHandle: number | null = null;
	let lastPointer = { x: 0, y: 0 };

	/** Server enforces the same rule (Owner/Admin/Moderator) in channel_ops.rs. */
	$: canReorderChannels = ['owner', 'admin', 'mod'].includes($currentUser?.highestRole || '');

	// Discord-style: hovering a COLLAPSED folder mid-drag expands it after a
	// short dwell, so you can see inside and drop into it.
	const CATEGORY_AUTO_EXPAND_MS = 400;
	let autoExpandTimer: ReturnType<typeof setTimeout> | null = null;
	let autoExpandCategoryId: string | null = null;

	function clearAutoExpand() {
		if (autoExpandTimer) { clearTimeout(autoExpandTimer); autoExpandTimer = null; }
		autoExpandCategoryId = null;
	}

	function scheduleAutoExpand(catId: string) {
		if (autoExpandCategoryId === catId && autoExpandTimer) return;
		clearAutoExpand();
		if (!collapsedCategories.has(catId)) return;
		autoExpandCategoryId = catId;
		autoExpandTimer = setTimeout(() => {
			autoExpandTimer = null;
			autoExpandCategoryId = null;
			toggleCategory(catId);
		}, CATEGORY_AUTO_EXPAND_MS);
	}

	function isDraggingAnything(): boolean {
		return Boolean(draggedChannelId || draggedCategoryId);
	}

	function clearChannelDragState() {
		draggedChannelId = null;
		draggedCategoryId = null;
		activeGap = null;
		dropLine = null;
		lastPointer = { x: 0, y: 0 };
		stopDragFrame();
		clearAutoExpand();
	}

	function stopDragFrame() {
		if (dragFrameHandle !== null) {
			cancelAnimationFrame(dragFrameHandle);
			dragFrameHandle = null;
		}
	}

	/** Anchors the drag may land on, in document order. */
	function collectAnchors(): DragAnchor[] {
		if (!channelListEl) return [];
		const nodes = channelListEl.querySelectorAll<HTMLElement>('[data-drop-anchor]');
		const anchors: DragAnchor[] = [];
		for (const node of nodes) {
			const rect = node.getBoundingClientRect();
			if (rect.height <= 0) continue;
			anchors.push({
				kind: (node.dataset.dropAnchor as 'folder' | 'channel') || 'channel',
				id: node.dataset.channelId || node.dataset.folderId || '',
				parentFolderId: node.dataset.parentFolder ? node.dataset.parentFolder : null,
				top: rect.top,
				bottom: rect.bottom
			});
		}
		return anchors;
	}

	function dragFrame() {
		dragFrameHandle = null;
		const listEl = channelListEl;
		if (!listEl || !isDraggingAnything()) return;

		// Edge auto-scroll so below-the-fold targets are reachable mid-drag
		// (native DnD blocks wheel scroll in Gecko/Blink).
		const containerRect = listEl.getBoundingClientRect();
		const EDGE = 36;
		const distanceUp = lastPointer.y - (containerRect.top + EDGE);
		const distanceDown = containerRect.bottom - EDGE - lastPointer.y;
		if (distanceUp < 0) listEl.scrollTop += Math.max(4, Math.min(18, -distanceUp / 3));
		else if (distanceDown < 0) listEl.scrollTop -= Math.max(4, Math.min(18, -distanceDown / 3));

		// The tail gap ("end of the list") sits under the CHANNELS section.
		const tailY = channelSectionEl ? Math.min(channelSectionEl.getBoundingClientRect().bottom, containerRect.bottom) : containerRect.bottom;
		const resolved = resolveDropGap(
			collectAnchors(),
			lastPointer.y,
			Boolean(draggedCategoryId),
			containerRect.top,
			listEl.scrollTop,
			tailY
		);

		// Collapsed-folder dwell: hovering a collapsed folder's interior target
		// expands it after the dwell window so its children become droppable.
		if (resolved.gap?.scope === 'folder' && collapsedCategories.has(resolved.gap.categoryId)) {
			scheduleAutoExpand(resolved.gap.categoryId);
		} else {
			clearAutoExpand();
		}

		if (!resolved.gap || resolved.lineY === null) {
			activeGap = null;
			dropLine = null;
		} else {
			activeGap = resolved.gap;
			dropLine = { y: resolved.lineY, x: resolved.indented ? FOLDER_LINE_X : ROOT_LINE_X };
		}

		dragFrameHandle = requestAnimationFrame(dragFrame);
	}

	function handleListDragOver(event: DragEvent) {
		if (!canReorderChannels || !isDraggingAnything()) return;
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
		lastPointer = { x: event.clientX, y: event.clientY };
		if (dragFrameHandle === null) dragFrameHandle = requestAnimationFrame(dragFrame);
	}

	function handleListDragLeave(event: DragEvent) {
		// Only hide the line when the cursor truly left the scroll container
		// (child-to-child transitions bubble dragleave with an inside target).
		if (!channelListEl) return;
		const next = event.relatedTarget as Node | null;
		if (next && channelListEl.contains(next)) return;
		activeGap = null;
		dropLine = null;
	}

	function handleListDrop(event: DragEvent) {
		event.preventDefault();
		const gap = activeGap;
		if (gap) commitMoveToGap(gap);
		clearChannelDragState();
	}

	/**
	 * Translate a hover gap into persisted orders against the FULL model
	 * (never the search-filtered view). Reuses the existing order emitters so
	 * the optimistic store update + socket payload contract is unchanged.
	 */
	function commitMoveToGap(gap: DropGap) {
		const draggedId = draggedCategoryId || draggedChannelId;
		if (!draggedId) return;
		if (gap.scope === 'folder-header') {
			if (draggedCategoryId) reorderCategoryFolders(draggedCategoryId, gap.categoryId, gap.pos);
			else moveChannelAroundCategory(draggedId, gap.categoryId, gap.pos);
		} else if (gap.scope === 'root') {
			// Handles loose channels AND folders (folders carry their children).
			moveItemToRootGap(draggedId, gap.anchorId, gap.pos);
		} else if (gap.scope === 'folder' && draggedChannelId) {
			moveChannelIntoFolderGap(draggedId, gap.categoryId, gap.anchorId, gap.pos);
		}
	}

	/** Move any root item (loose channel OR folder) relative to another root item. */
	function moveItemToRootGap(itemId: string, anchorId: string | null, pos: 'before' | 'after') {
		const dragged = $channels.find((c) => c.id === itemId);
		if (!dragged || dragged.id === anchorId) return;
		const folderIds = new Set($channels.filter((c) => (c.type as string | undefined) === 'category').map((c) => c.id));
		const extra: { id: string; position: number; parentId: string | null }[] = [];
		// Reindex the source folder when the item leaves one.
		if (dragged.parentId && folderIds.has(dragged.parentId)) {
			sectionOf(dragged.parentId)
				.filter((c) => c.id !== itemId)
				.forEach((c, i) => extra.push({ id: c.id, position: i, parentId: dragged.parentId ?? null }));
		}
		const nextRoot = insertRelative(
			rootItems().filter((c) => c.id !== itemId),
			itemId,
			anchorId ?? '',
			pos,
			{ ...dragged, parentId: undefined }
		);
		emitRootOrders(nextRoot, extra);
	}

	/** Positional insert of a channel into a folder at the hovered gap. */
	function moveChannelIntoFolderGap(
		channelId: string,
		categoryId: string,
		anchorId: string | null,
		pos: 'before' | 'after'
	) {
		const allCh = sharedChannelsOnly($channels);
		const dragged = allCh.find((c) => c.id === channelId);
		if (!dragged || (dragged.type as string | undefined) === 'category') return;
		const sourceParentId = dragged.parentId ?? null;
		const orders: { id: string; position: number; parentId: string | null }[] = [];

		const destChildren = allCh
			.filter(
				(c) =>
					(c.parentId ?? null) === categoryId &&
					c.id !== channelId &&
					(c.type as string | undefined) !== 'category'
			)
			.sort((a, b) => (a.position ?? 999) - (b.position ?? 999));
		let insertAt = destChildren.length;
		if (anchorId) {
			const anchorIdx = destChildren.findIndex((c) => c.id === anchorId);
			insertAt = anchorIdx === -1 ? destChildren.length : anchorIdx + (pos === 'after' ? 1 : 0);
		}
		destChildren.splice(insertAt, 0, { ...dragged, parentId: categoryId });
		destChildren.forEach((c, i) => orders.push({ id: c.id, position: i, parentId: categoryId }));

		if (sourceParentId !== categoryId) {
			allCh
				.filter(
					(c) =>
						(c.parentId ?? null) === sourceParentId &&
						c.id !== channelId &&
						(sourceParentId === null || (c.type as string | undefined) !== 'category')
				)
				.sort((a, b) => (a.position ?? 999) - (b.position ?? 999))
				.forEach((c, i) => orders.push({ id: c.id, position: i, parentId: sourceParentId }));
		}
		if (orders.length > 0) reorderChannels(orders);
	}

	function handleChannelDragStart(e: DragEvent, channelId: string) {
		if (!canReorderChannels) { e.preventDefault(); return; }
		// Don't steal category-folder drags
		const ch = $channels.find((c) => c.id === channelId);
		if ((ch?.type as string | undefined) === 'category') return;
		draggedCategoryId = null;
		draggedChannelId = channelId;
		if (e.dataTransfer) {
			e.dataTransfer.effectAllowed = 'move';
			e.dataTransfer.setData('text/plain', channelId);
			e.dataTransfer.setData('application/x-wabi-channel', channelId);
			// Ghost stays readable; row itself dims via is-dragging.
			try {
				const row = e.currentTarget as HTMLElement | null;
				if (row) e.dataTransfer.setDragImage(row, 16, 16);
			} catch {
				/* setDragImage optional */
			}
		}
	}

	function handleCategoryFolderDragStart(e: DragEvent, catId: string) {
		if (!canReorderChannels) { e.preventDefault(); return; }
		draggedChannelId = null;
		draggedCategoryId = catId;
		if (e.dataTransfer) {
			e.dataTransfer.effectAllowed = 'move';
			e.dataTransfer.setData('text/plain', catId);
			e.dataTransfer.setData('application/x-wabi-category', catId);
			try {
				const row = e.currentTarget as HTMLElement | null;
				if (row) e.dataTransfer.setDragImage(row, 12, 12);
			} catch {
				/* optional */
			}
		}
	}

	function rootItems(): Channel[] {
		const folderIds = new Set(
			$channels.filter((c) => (c.type as string | undefined) === 'category').map((c) => c.id)
		);
		return sharedChannelsOnly($channels)
			.filter((c) => {
				const type = c.type as string | undefined;
				if (type === 'thread_public' || type === 'thread_private') return false;
				if (type === 'category') return true;
				return !c.parentId || !folderIds.has(c.parentId);
			})
			.sort((a, b) => (a.position ?? 999) - (b.position ?? 999) || a.name.localeCompare(b.name));
	}

	function emitRootOrders(nextRoot: Channel[], extra: { id: string; position: number; parentId: string | null }[] = []) {
		// Root rows are unfoldered; a row still holding a non-folder parent (a
		// breakout under its voice channel) keeps that link.
		const orders = nextRoot.map((channel, index) => ({
			id: channel.id,
			position: index,
			parentId: channel.parentId ?? channel.parentChannelId ?? null
		}));
		for (const item of extra) {
			if (!orders.some((order) => order.id === item.id)) orders.push(item);
		}
		if (orders.length > 0) reorderChannels(orders);
	}

	function sectionOf(parentId: string | null) {
		return sharedChannelsOnly($channels)
			.filter(
				(c) =>
					(c.parentId ?? null) === parentId &&
					(c.type as string | undefined) !== 'category' &&
					(c.type as string | undefined) !== 'thread_public' &&
					(c.type as string | undefined) !== 'thread_private'
			)
			.sort((a, b) => (a.position ?? 999) - (b.position ?? 999));
	}

	function insertRelative(list: Channel[], fromId: string, toId: string, pos: 'before' | 'after', fallback?: Channel): Channel[] {
		const next = list.filter((channel) => channel.id !== fromId);
		const moved = list.find((channel) => channel.id === fromId) ?? fallback;
		const toIdx = next.findIndex((channel) => channel.id === toId);
		if (!moved) return next;
		if (toIdx === -1) {
			next.push(moved);
			return next;
		}
		next.splice(pos === 'after' ? toIdx + 1 : toIdx, 0, moved);
		return next;
	}

	function handleChannelDragEnd() {
		clearChannelDragState();
	}

	function moveChannelToCategory(channelId: string, catId: string) {
		const allCh = sharedChannelsOnly($channels);
		const dragged = allCh.find((c) => c.id === channelId);
		if (!dragged || (dragged.type as string | undefined) === 'category' || dragged.id === catId) return;
		const sourceParentId = dragged.parentId ?? null;
		const orders: { id: string; position: number; parentId: string | null }[] = [];

		const targetList = allCh
			.filter(
				(c) =>
					(c.parentId ?? null) === catId &&
					c.id !== dragged.id &&
					(c.type as string | undefined) !== 'category'
			)
			.sort((a, b) => (a.position ?? 999) - (b.position ?? 999));
		targetList.forEach((ch, i) => orders.push({ id: ch.id, position: i, parentId: catId }));
		orders.push({ id: dragged.id, position: targetList.length, parentId: catId });

		if (sourceParentId !== catId) {
			const sourceList = allCh
				.filter(
					(c) =>
						(c.parentId ?? null) === sourceParentId &&
						c.id !== dragged.id &&
						(sourceParentId === null || (c.type as string | undefined) !== 'category')
				)
				.sort((a, b) => (a.position ?? 999) - (b.position ?? 999));
			sourceList.forEach((ch, i) => orders.push({ id: ch.id, position: i, parentId: sourceParentId }));
		}
		if (orders.length > 0) reorderChannels(orders);
	}

	/** Move a channel out of any folder and into the top-level channel list. */
	function moveChannelToRoot(channelId: string, requestedIndex?: number) {
		const dragged = $channels.find((c) => c.id === channelId);
		if (!dragged || (dragged.type as string | undefined) === 'category') return;
		const extra: { id: string; position: number; parentId: string | null }[] = [];
		if (dragged.parentId) {
			sectionOf(dragged.parentId)
				.filter((channel) => channel.id !== dragged.id)
				.forEach((channel, index) => extra.push({ id: channel.id, position: index, parentId: dragged.parentId ?? null }));
		}
		const nextRoot = rootItems().filter((channel) => channel.id !== dragged.id);
		const insertAt = Math.max(0, Math.min(nextRoot.length, requestedIndex ?? nextRoot.length));
		nextRoot.splice(insertAt, 0, { ...dragged, parentId: undefined });
		emitRootOrders(nextRoot, extra);
	}

	/** Reorder a channel into the root sequence immediately before or after a folder. */
	function moveChannelAroundCategory(channelId: string, categoryId: string, position: 'before' | 'after') {
		const dragged = $channels.find((c) => c.id === channelId);
		if (!dragged || (dragged.type as string | undefined) === 'category') return;
		const extra: { id: string; position: number; parentId: string | null }[] = [];
		if (dragged.parentId) {
			sectionOf(dragged.parentId)
				.filter((channel) => channel.id !== dragged.id)
				.forEach((channel, index) => extra.push({ id: channel.id, position: index, parentId: dragged.parentId ?? null }));
		}
		const nextRoot = insertRelative(
			rootItems().map((channel) => (channel.id === dragged.id ? { ...channel, parentId: undefined } : channel)),
			dragged.id,
			categoryId,
			position,
			{ ...dragged, parentId: undefined }
		);
		emitRootOrders(nextRoot, extra);
	}

	/** Reorder a folder among the mixed root list, not a separate folder-only list. */
	function reorderCategoryFolders(fromId: string, toId: string, pos: 'before' | 'after') {
		emitRootOrders(insertRelative(rootItems(), fromId, toId, pos));
	}

	/** R5: lists bind is-dragging on the row being dragged */
	function isChannelDragging(channelId: string): boolean {
		return draggedChannelId === channelId || draggedCategoryId === channelId;
	}
	async function handleCreateChannel() {
		const channelName = newChannelName.trim();
		if (!channelName || creatingChannel) return;
		createChannelError = '';
		creatingChannel = true;
		try {
			let parentId: string | null = null;
			const placingInFolder = newChannelType !== 'category';

			if (placingInFolder && createFolderChoice === '__new__') {
				const folderName = createNewFolderName.trim();
				if (!folderName) {
					createChannelError = $_('chan_sidebar.err_folder_name');
					creatingChannel = false;
					return;
				}
				// Create folder first, then nest the channel under it.
				const folderId = await createChannel(folderName, undefined, 'category', false);
				parentId = folderId ?? null;
				if (!parentId) {
					console.warn('[sidebar] folder created but id not found; channel will be top-level');
				}
			} else if (placingInFolder && createFolderChoice !== 'none') {
				parentId = createFolderChoice;
			}

			const createdType = newChannelType;
			const createdId = await createChannel(
				channelName,
				newChannelDescription.trim(),
				createdType,
				newChannelForceSpoiler,
				undefined,
				parentId,
				newChannelAi && aiCanUse(createdType) ? { refused: (why) => showToast(why, 'error') } : undefined,
				hasChannelGate(createdType) ? { ...newChannelAccess, aiSpace: ownerIsCreating ? newChannelAiSpace : '', ignored: () => showToast($_('cch.access_ignored'), 'error', 15_000) } : undefined
			);
			if (newChannelNotify && createdId && roomCanNotify(createdType)) void notifyAboutRoom(createdId).then((on) => { if (!on) showToast($_('cch.notify_failed'), 'error'); });
			newChannelNotify = true;
			newChannelName = '';
			newChannelDescription = '';
			newChannelType = 'text';
			newChannelForceSpoiler = false;
			newChannelAccess = OPEN_TO_ALL; newChannelAiSpace = '';
			createFolderChoice = 'none';
			createNewFolderName = '';
			showCreateInput = false;
			if (createdId) void showNew(createdId, parentId);
			// Project channels land in the shared Project workspace.
			if ((createdType === 'lore' || createdType === 'planning') && createdId) {
				// give the optimistic upsert a tick, then switch into it
				await new Promise((r) => setTimeout(r, 50));
				openChannel(createdId);
			}
		} catch (error) {
			createChannelError = error instanceof Error ? error.message : $_('chan_sidebar.err_create');
		} finally {
			creatingChannel = false;
		}
	}
	/** What was just made is seen: the folders around it open, and a long list moves just far enough. */
	async function showNew(id: string, folderId: string | null) {
		const folder = mixedRootItems.find((item) => item.id === folderId);
		if (folder?.kind === 'folder') for (const shut of [folder.id, ...folder.within]) if (collapsedCategories.has(shut)) toggleCategory(shut);
		isTextSectionExpanded = true;
		await tick();
		const row = CSS.escape(id);
		channelSectionEl?.querySelector(`[data-channel-id="${row}"], [data-folder-id="${row}"]`)?.scrollIntoView({ block: 'nearest' });
	}
	function closeCreateForm() {
		showCreateInput = false;
		newChannelNotify = true;
		newChannelAccess = OPEN_TO_ALL; newChannelAiSpace = '';
		createChannelError = '';
		createFolderChoice = 'none';
		createNewFolderName = '';
	}
	/** The confirm names what is deleted: "Delete this voice room?", never "channel" for a room. */
	$: deleteCopy = deleteConfirmCopy(channelToDeleteNoun, channelToDeleteName || channelToDelete, channelToDeleteChildCount, $_, channelToDeleteHasProject);
	function handleDeleteChannel(id: string) {
		const channel = $channels.find((item) => item.id === id);
		channelToDelete = id;
		channelToDeleteName = channel?.name || id;
		channelToDeleteNoun = channelNoun(channel?.type as string | undefined);
		channelToDeleteChildCount = roomsBelow($channels, id);
		channelToDeleteHasProject = holdsProject($channels, id);
		showDeleteConfirm = true;
	}
	async function confirmDeleteChannel() {
		if (!channelToDelete || deletingChannel) return;
		deletingChannel = true;
		deleteChannelError = '';
		try {
			const words = deletedRoomWords(await deleteChannel(channelToDelete), $_);
			showDeleteConfirm = false;
			if (words) showToast(words);
		} catch (error) {
			deleteChannelError = error instanceof Error ? error.message : $_('chan_sidebar.err_delete_channel');
		} finally {
			deletingChannel = false;
		}
	}
	async function confirmDeleteChannelPreserveChildren() {
		if (!channelToDelete || deletingChannel) return;
		deletingChannel = true;
		deleteChannelError = '';
		try {
			await deleteChannelWithOptions(channelToDelete, { preserveChildren: true });
			showDeleteConfirm = false;
		} catch (error) {
			deleteChannelError = error instanceof Error ? error.message : $_('chan_sidebar.err_delete_folder');
		} finally {
			deletingChannel = false;
		}
	}
	function handleShowPinnedMessages(id: string) { selectedChannelForPinned = id; showPinnedModal = true; }
	async function handleOpenChannelSettings(ch: Channel) {
		selectedChannelForSettings = ch;
		try { ChannelSettingsModal ??= (await import('./sidebar/ChannelSettingsModal.svelte')).default; }
		catch { showToast($_('owner_reminder.not_loaded'), 'error'); return; }
		// Another room was pressed meanwhile: that press opens it.
		if (selectedChannelForSettings === ch) showChannelSettingsModal = true;
	}
	function handleDeleteFromSettings(e: CustomEvent<{ channel: Channel }>) {
		showChannelSettingsModal = false;
		handleDeleteChannel(e.detail.channel.id);
	}
	function handleSaveChannelSettings(e: CustomEvent<{ channelId: string; updates: Parameters<typeof updateChannelSettings>[1] }>) { updateChannelSettings(e.detail.channelId, e.detail.updates); showChannelSettingsModal = false; }
	function handleChannelLongPress(e: TouchEvent, ch: Channel) { const t = e.touches?.[0] || e.changedTouches?.[0]; if (t) handleChannelRightClick(new MouseEvent('contextmenu', { clientX: t.clientX, clientY: t.clientY, bubbles: true }), ch); }
	function handleChannelRightClick(e: MouseEvent, ch: Channel) { e.preventDefault(); contextMenuChannel = ch; contextMenuPosition = { x: e.clientX, y: e.clientY }; showContextMenu = true; if (channelsToAlert(ch).length > 0) void loadPushChannelChoice(); }
	/** The channels whose notifications this row's menu switches: its own, or all of a folder. */
	function channelsToAlert(ch: Channel, user = $currentUser, rooms = $channels): string[] {
		// Guests have no notifications of their own.
		if (!user?.dbUserId || user.isRegistered === false) return [];
		return (ch.type as string | undefined) === 'category' ? pushChannelsInFolder(rooms, ch.id) : buildPushChannelRows([ch]).map((row) => row.id);
	}
	let switchingAlerts = false;
	/** The menu closes at once, so what came of it is said in a toast, in full when nothing would ring here. */
	async function switchAlerts(ch: Channel, ids: string[], on: boolean): Promise<void> {
		if (switchingAlerts) return;
		switchingAlerts = true;
		try {
			const result = await switchPushChannels(ids, on);
			if (result.saved === false) { showToast($_('notif.channel_not_saved')); return; }
			if (result.closed.length > 0) showToast(ids.length === 1 ? $_('notif.join_failed') : $_('notif.joined_not_all', { values: { count: result.closed.length } }), 'warning');
			if (result.closed.length === ids.length) return;
			const said = $_(on ? 'notif.room_on' : 'notif.room_off', { values: { name: ch.name } });
			// Asked for only now, like the push client in it: pushChannelChoice.ts says why.
			const reach = on ? await import('$lib/pwa/pushReach').then((push) => push.alertsReachThisDevice()).catch(() => 'yes' as const) : 'yes';
			if (reach === 'yes') showToast(said, 'info');
			else showToast(`${said} ${$_(reach === 'app' ? 'notif.not_this_app' : 'notif.not_this_device')}`, 'warning', 10_000);
		} finally {
			switchingAlerts = false;
		}
	}
	function closeContextMenu() { showContextMenu = false; contextMenuChannel = null; }
	function isChannelBookmarked(ch: Channel) { return $activeServerSettings.bookmarkedChannelIds.includes(ch.id); }
	function toggleChannelBookmark(ch: Channel) { isChannelBookmarked(ch) ? unpinChannel(ch.id) : pinChannel(ch.id); }

	// Built when the menu opens; the reactive inputs are passed in so a mute or follow change
	// while it is open re-renders the rows.
	$: channelMenuItems = contextMenuChannel
		? buildChannelMenuItems(contextMenuChannel, { muted: mutedChannelIds, bookmarked: $activeServerSettings.bookmarkedChannelIds, followed: followedChannelIds, unreadCounts: $channelUnreadCounts, alerts: $pushChannelChoice, canCreate: canCreateChannel, layout: $layoutStore, switching: switchingAlerts, followedChannels: $currentServerFollowedChannels, followPrefs: followedChannelPreferences, categories: allCategories, canReorder: canReorderChannels, canDelete: $canDeleteCommunityChannel, user: $currentUser, rooms: $channels, breakouts: breakoutChannelsByParent })
		: [];
	/**
	 * Channel menu (spec §7.4, §9.6): sentence case at the source, kicker groups (Open, Follow,
	 * Organize, Move to folder), one glyph per meaning (star = bookmark, pin = pinned messages),
	 * folders as menuitemradio rows, and the destructive row last. Toggles keep one label and
	 * report their state through `checked` ("Mute channel", checked), never a flipped verb.
	 */
	function buildChannelMenuItems(
		ch: Channel,
		state: { muted: Set<string>; bookmarked: string[]; followed: Set<string>; unreadCounts: Record<string, number>; alerts: PushChannelChoice; canCreate: boolean; layout: typeof $layoutStore; switching: boolean; followedChannels: typeof $currentServerFollowedChannels; followPrefs: typeof followedChannelPreferences; categories: Channel[]; canReorder: boolean; canDelete: boolean; user: typeof $currentUser; rooms: Channel[]; breakouts: typeof breakoutChannelsByParent }
	): MenuEntry[] {
		const sup = ch.type === 'text' || ch.type === 'public' || ch.type === 'group' || !ch.type;
		const isCategory = (ch.type as string | undefined) === 'category';
		const isVoiceRoom = ch.type === 'voice';
		const noun = channelNoun(ch.type as string | undefined);
		const followed = sup && state.followed.has(ch.id);
		const muted = state.muted.has(ch.id);
		const items: MenuEntry[] = [];

		if (isCategory && state.canCreate) {
			items.push({ id: 'new-channel-here', label: $_('chan_sidebar.new_channel_here'), icon: 'plus', onSelect: () => openCreateForm('text', ch.id) });
		}
		if (!isCategory) {
			const ways: MenuEntry[] = [];
			// Beside the page: the stage keeps its channel and this one opens in the dock. A phone has no beside.
			if (isTextLikeChannelType(ch.type) && !state.layout.isMobile) {
				ways.push(
					{ id: 'open-side-panel', label: $_('chan_sidebar.open_side'), icon: 'sidebarRight', onSelect: () => { openChannelInDock(ch); } },
					{ id: 'open-floating-panel', label: $_('chan_sidebar.open_float'), icon: 'float', onSelect: () => { openChannelFloating(ch); } }
				);
			}
			if (canOpenDetachedPanel()) {
				ways.push({ id: 'open-os-window', label: $_('chan_sidebar.open_window'), icon: 'externalLink', onSelect: () => { void openChannelWindow(ch); } });
			}
			// The hover tray's whiteboard key, reachable on touch too (the tray is hidden there).
			if (isVoiceRoom) {
				ways.push({ id: 'open-whiteboard', label: $_('chan_sidebar.open_whiteboard'), icon: 'whiteboard', onSelect: () => openVoiceChannelWhiteboard(ch.id) });
			}
			if (ways.length) items.push({ id: 'open-kicker', type: 'kicker', label: $_('chan_sidebar.kick_open') }, ...ways);
		}

		const alertIds = channelsToAlert(ch, state.user, state.rooms);
		if (alertIds.length > 0) {
			const on = alertIds.filter((id) => state.alerts.on.has(id)).length;
			const ready = state.alerts.state === 'ready';
			items.push(
				{ id: 'notify-kicker', type: 'kicker', label: $_('chan_sidebar.kick_notif') },
				{
					id: 'toggle-notify',
					label: isCategory ? $_('chan_sidebar.notify_folder') : $_('chan_sidebar.notify_me'),
					icon: 'bell',
					role: 'menuitemcheckbox',
					checked: ready && on === alertIds.length,
					disabled: !ready || state.switching,
					hint: state.alerts.state === 'loading' ? $_('chan_sidebar.notif_loading')
						: !ready ? $_('chan_sidebar.notif_unknown')
						: isCategory ? $_('notif.channels_count', { values: { on, total: alertIds.length } }) : undefined,
					onSelect: () => void switchAlerts(ch, alertIds, on < alertIds.length)
				}
			);
		}

		if (sup) {
			const followCount = state.followedChannels.length;
			items.push(
				{ id: 'follow-kicker', type: 'kicker', label: $_('chan_sidebar.kick_follow') },
				{ id: 'toggle-follow', label: $_('chan_sidebar.follow_noun', { values: { noun: $_(noun === 'folder' ? 'chan_sidebar.noun_folder' : noun === 'voice room' ? 'chan_sidebar.noun_voice_room' : noun === 'group' ? 'chan_sidebar.noun_group' : 'chan_sidebar.noun_channel') } }), icon: 'feed', role: 'menuitemcheckbox', checked: followed, hint: $_('chan_sidebar.follow_what'), onSelect: () => toggleChannelFollowState(ch.id) },
				{ id: 'follow-alerts', label: followed ? $_('chan_sidebar.change_alerts') : $_('chan_sidebar.follow_noun_alerts', { values: { noun: $_(noun === 'folder' ? 'chan_sidebar.noun_folder' : noun === 'voice room' ? 'chan_sidebar.noun_voice_room' : noun === 'group' ? 'chan_sidebar.noun_group' : 'chan_sidebar.noun_channel') } }), icon: 'flag', hint: $_(FOLLOW_ALERT_LEVEL_KEYS[state.followPrefs.get(ch.id)?.alertLevel || 'off']), onSelect: () => cycleFollowAlert(ch.id) },
				{ id: 'follow-feed', label: $_('chan_sidebar.open_follow_feed'), icon: 'list', hint: followCount > 0 ? $_('chan_sidebar.n_followed', { values: { count: followCount } }) : $_('chan_sidebar.none_followed'), disabled: followCount === 0, onSelect: openFollowingView }
			);
		}

		items.push({ id: 'organize-kicker', type: 'kicker', label: $_('chan_sidebar.kick_organize') });
		if (!isCategory) {
			items.push(
				{ id: 'pin-channel', label: state.bookmarked.includes(ch.id) ? $_('chan_sidebar.remove_bookmark') : $_('chan_sidebar.bookmark_noun', { values: { noun: $_(noun === 'folder' ? 'chan_sidebar.noun_folder' : noun === 'voice room' ? 'chan_sidebar.noun_voice_room' : noun === 'group' ? 'chan_sidebar.noun_group' : 'chan_sidebar.noun_channel') } }), icon: 'star', onSelect: () => toggleChannelBookmark(ch) },
				{ id: 'pinned-messages', label: $_('chan_sidebar.pinned_messages'), icon: 'pin', onSelect: () => handleShowPinnedMessages(ch.id) }
			);
		}
		items.push({ id: 'toggle-mute-channel', label: $_('chan_sidebar.mute_noun', { values: { noun: $_(noun === 'folder' ? 'chan_sidebar.noun_folder' : noun === 'voice room' ? 'chan_sidebar.noun_voice_room' : noun === 'group' ? 'chan_sidebar.noun_group' : 'chan_sidebar.noun_channel') } }), icon: 'eyeOff', role: 'menuitemcheckbox', checked: muted, onSelect: () => toggleServerMutedChannelId(ch.id) });
		// This entry only (a folder: its channels). Mark all read lives in the CHANNELS menu.
		if (!isVoiceRoom) {
			const unreadHere = unreadIdsFor(ch, state.unreadCounts, state.rooms);
			items.push({
				id: 'mark-read',
				label: isCategory ? $_('chan_sidebar.mark_folder_read') : $_('chan_sidebar.mark_read'),
				icon: 'check',
				disabled: unreadHere.length === 0,
				hint: unreadHere.length === 0 ? $_('chan_sidebar.nothing_unread') : undefined,
				onSelect: () => markEntriesRead(unreadHere)
			});
		}
		items.push({ id: 'channel-settings', label: $_(noun === 'folder' ? 'chan_sidebar.settings_folder' : noun === 'voice room' ? 'chan_sidebar.settings_voice_room' : noun === 'group' ? 'chan_sidebar.settings_group' : 'chan_sidebar.settings_channel'), icon: 'gear', onSelect: () => handleOpenChannelSettings(ch) });
		if (!isCategory && state.canCreate) {
			items.push({ id: 'create-category', label: $_('chan_sidebar.new_folder'), icon: 'folder', onSelect: openCreateFormForCategory });
		}

		if (!isCategory && state.categories.length > 0 && state.canReorder) {
			items.push({ id: 'move-kicker', type: 'kicker', label: $_('chan_sidebar.move_to_folder') });
			for (const cat of state.categories) {
				items.push({
					id: `move-to-${cat.id}`,
					label: cat.name,
					keepCase: true,
					role: 'menuitemradio',
					checked: ch.parentId === cat.id,
					onSelect: () => moveChannelToCategory(ch.id, cat.id)
				});
			}
			items.push({ id: 'move-to-root', label: $_('chan_sidebar.no_folder'), role: 'menuitemradio', checked: !ch.parentId, onSelect: () => { if (ch.parentId) moveChannelToRoot(ch.id); } });
		}

		if (isVoiceRoom && !ch.isBreakout) {
			items.push({ id: 'voice-kicker', type: 'kicker', label: $_('chan_sidebar.kick_voice_room') });
			items.push(
				(state.breakouts[ch.id] || []).length > 0
					? { id: 'close-breakout-rooms', label: $_('chan_sidebar.close_breakout'), icon: 'undo', onSelect: () => handleCloseBreakoutRooms(ch) }
					: { id: 'create-breakout-rooms', label: $_('chan_sidebar.create_breakout'), icon: 'layers', onSelect: () => handleCreateBreakoutRooms(ch) }
			);
		}

		// Destructive action always last (§7.4), behind a confirm.
		if (ch.id !== 'general' && ch.id !== 'voice' && !ch.isBreakout && (noun === 'group' ? state.canCreate : state.canDelete)) {
			items.push({ id: 'danger-divider', type: 'separator' }, { id: 'delete-channel', label: $_('chan_sidebar.delete_noun', { values: { noun: $_(noun === 'folder' ? 'chan_sidebar.noun_folder' : noun === 'voice room' ? 'chan_sidebar.noun_voice_room' : noun === 'group' ? 'chan_sidebar.noun_group' : 'chan_sidebar.noun_channel') } }), icon: 'trash', danger: true, onSelect: () => handleDeleteChannel(ch.id) });
		}
		return items;
	}

	/** Open the create dialog on a kind (the CHANNELS / VOICE menus and buttons), or in a folder (its own + and menu). */
	function openCreateForm(type: CreateableChannelType, folderId = 'none') {
		if (type === 'lore' && !loreAvailable) return;
		newChannelType = type;
		createChannelError = '';
		createFolderChoice = type === 'category' ? 'none' : folderId;
		createNewFolderName = '';
		showCreateInput = true;
		// Re-probe lore capability when the form opens: the mount-time check
		// may have raced the very first page load and returned false, which
		// would otherwise leave a Project's files stuck as unavailable.
		void refreshLoreCapability();
	}

	/** The CHANNELS kicker menu (spec §8.1): New channel, New voice room, New folder, Mark all read. */
	$: channelsMenuItems = [
		...(canCreateChannel
			? ([
					{ id: 'new-channel', label: $_('sidebar.new_channel'), icon: 'plus', onSelect: () => openCreateForm('text') },
					{ id: 'new-voice-room', label: $_('sidebar.new_voice_room'), icon: 'mic', onSelect: () => openCreateForm('voice') },
					{ id: 'new-folder', label: $_('sidebar.new_folder'), icon: 'folder', onSelect: openCreateFormForCategory },
					{ id: 'channels-divider', type: 'separator' }
				] satisfies MenuEntry[])
			: []),
		{
			id: 'mark-all-read',
			label: $_('sidebar.mark_all_read'),
			icon: 'check',
			disabled: communityUnread.length === 0,
			hint: communityUnread.length === 0 ? $_('chan_sidebar.nothing_unread') : undefined,
			onSelect: markCommunityRead
		}
	] satisfies MenuEntry[];

	/** Row B: the search field opens the jump palette (§7.24); typing in it carries the text over. */
	function openSearch(event: MouseEvent) {
		openPalette('all', { origin: event.currentTarget as HTMLElement | null });
	}
	function handleSearchKeydown(event: KeyboardEvent) {
		if (event.ctrlKey || event.metaKey || event.altKey) return;
		if (event.key.length === 1 && event.key !== ' ') {
			event.preventDefault();
			openPalette('all', { query: event.key, origin: event.currentTarget as HTMLElement | null });
		}
	}

	function openCreateFormForCategory() {
		newChannelType = 'category';
		createChannelError = '';
		createFolderChoice = 'none';
		createNewFolderName = '';
		showCreateInput = true;
		void refreshLoreCapability();
	}

	/** Re-probe lore addon capability (mount-time check may have raced). */
	function refreshLoreCapability(): void {
		void hasAddonCapability('lore').then((ok) => {
			loreAvailable = ok;
		});
	}
</script>

<nav
	class="channel-sidebar"
	class:compact={isCompactSidebar}
	class:narrow={widthTier === 'narrow'}
	class:nav-right={!$layoutStore.isMobile && $layoutStore.navDock === 'right'}
	style:width={$layoutStore.isMobile ? '100%' : $compactShellTier === 'full' ? null : `${$compactShellTier === 'compact' ? 60 : $layoutStore.channelSidebarWidth}px`}
	aria-label={currentServerLabel}
>
	<!--
		Names show in tooltips only in the 60px rail, so a Tooltip (its bubble, observers and
		listeners) is mounted only there; the full column renders the bare controls.
	-->
	{#snippet homeButton()}
		<button
			type="button"
			class="server-identity sb-home"
			class:active={sidebarPlace === 'server'}
			aria-label={`${currentServerLabel}, ${$_('places.server_home')}`}
			aria-current={sidebarPlace === 'server' ? 'page' : undefined}
			on:click={() => { dispatch('openServerHub'); dispatch('close'); }}
		>
			{#if serverIdentityIconUrl && !serverIdentityImageFailed}
				<img src={serverIdentityIconUrl} alt="" class="sb-mark sb-mark--image" use:inkLogo on:error={() => (serverIdentityImageFailed = true)} />
			{:else}
				<span class="sb-mark sb-enso" aria-hidden="true"></span>
			{/if}
			<span class="server-name">{currentServerLabel}</span>
		</button>
	{/snippet}
	{#snippet searchButton()}
		<button
			type="button"
			class="w-field w-field--chrome sb-search"
			aria-label={$_('sidebar.search')}
			aria-haspopup="dialog"
			aria-keyshortcuts="Control+K"
			on:click={openSearch}
			on:keydown={handleSearchKeydown}
		>
			<Icon name="search" size={16} />
			<span class="sb-search-label">{$_('sidebar.search')}</span>
			<kbd class="w-kbd">Ctrl K</kbd>
		</button>
	{/snippet}
	{#snippet dmsButton()}
		<button
			class="channel-btn messages-hub-btn"
			type="button"
			class:active={sidebarPlace === 'dm'}
			class:unread={dmUnreadCount > 0}
			on:click={openDmHub}
			aria-label={dmRowLabel(dmUnreadCount, friendRequestCount)}
			aria-current={sidebarPlace === 'dm' ? 'page' : undefined}
		>
			<span class="row-glyph" aria-hidden="true"><Icon name="dm" size={18} /></span>
			<span class="row-name">{$_('places.dms')}</span>
			<span class="row-trail" aria-hidden="true">
				{#if friendRequestCount > 0}
					<span class="row-mark row-mark--count" title={$_('chan_sidebar.friend_requests')}><Icon name="userPlus" size={14} /><span class="w-count">{formatBadge(friendRequestCount)}</span></span>
				{/if}
				{#if dmUnreadCount > 0}<span class="w-badge">{formatBadge(dmUnreadCount)}</span>{/if}
			</span>
		</button>
	{/snippet}

	{#snippet inviteButton()}
		<button class="channel-btn messages-hub-btn sb-invite" type="button" aria-haspopup="dialog" aria-label={$_('host_page.invite_friend')} on:click={() => void inviteFriend()}>
			<span class="row-glyph" aria-hidden="true"><Icon name="userPlus" size={18} /></span>
			<span class="row-name">{$_('host_page.invite_friend')}</span>
		</button>
	{/snippet}

	<!-- Masthead: row A (community, Switch server) + row B (search), one hairline at --w-mast. -->
	<header class="sb-mast">
		<div class="sb-head">
			<button type="button" class="mobile-close-btn w-ibtn" aria-label={$_('chan_sidebar.close_channels')} on:click={() => dispatch('close')}><Icon name="x" size={20} /></button>
			{#if isCompactSidebar}
				<Tooltip text={currentServerLabel} placement="right" describe={false}>{@render homeButton()}</Tooltip>
			{:else}
				{@render homeButton()}
			{/if}
			<button
				type="button"
				class="w-ibtn sb-switch"
				aria-label={$_('sidebar.switch_server')}
				title={$_('sidebar.switch_server')}
				on:click={() => dispatch('openServerSwitcher')}
			><Icon name="chevUpDown" size={18} /></button>
		</div>
		<div class="sb-search-row">
			{#if isCompactSidebar}
				<Tooltip text={$_('sidebar.search')} shortcut="Ctrl K" placement="right" describe={false}>{@render searchButton()}</Tooltip>
			{:else}
				{@render searchButton()}
			{/if}
		</div>
	</header>

	<div
		class="channel-list"
		bind:this={channelListEl}
		on:dragover={handleListDragOver}
		on:dragleave={handleListDragLeave}
		on:drop={handleListDrop}
	>
		<!-- DMs: the personal destination (spec D6: one name, "DMs"). -->
		<div class="personal-nav">
			{#if isCompactSidebar}
				<Tooltip text={$_('places.dms')} placement="right" describe={false}>{@render dmsButton()}</Tooltip>
			{:else}
				{@render dmsButton()}
			{/if}
			{#if canCreateInvites($currentUser?.highestRole)}
				{#if isCompactSidebar}
					<Tooltip text={$_('host_page.invite_friend')} placement="right" describe={false}>{@render inviteButton()}</Tooltip>
				{:else}
					{@render inviteButton()}
				{/if}
			{/if}
		</div>

		<!-- CHANNELS -->
		<div class="sb-sec">
			<button class="sb-sec-toggle" type="button" aria-expanded={isTextSectionExpanded} on:click={() => (isTextSectionExpanded = !isTextSectionExpanded)}>
				<span class="w-kicker">{$_('sidebar.channels')}</span>
				<span class="sb-sec-chevron" aria-hidden="true"><Icon name="chevDown" size={12} /></span>
			</button>
			<!-- The menu also holds Mark all read, so its name is the whole set, not "New channel". -->
			<Menu class="w-ibtn sb-sec-add" label={$_('sidebar.channel_actions')} triggerLabel={$_('sidebar.channel_actions')} align="end" items={channelsMenuItems}>
				<Icon name={canCreateChannel ? 'plus' : 'more'} size={14} />
			</Menu>
		</div>
		{#if isTextSectionExpanded}
		<div class="section-body" bind:this={channelSectionEl} transition:slide={sectionSlideParams}>
	{#each unfoldedRoot(shownRootItems, collapsedCategories) as item (item.id)}
		<div class="mixed-root-item" style:--folder-depth={item.kind === 'folder' ? Math.min(item.within.length, 3) : 0} animate:flip={rootFlipParams}>
		{#if item.kind === 'folder'}
		<div
			class="category-row"
			role="group"
			class:is-dragging={draggedCategoryId === item.id}
			draggable={canReorderChannels}
			data-drop-anchor="folder"
			data-folder-id={item.id}
			on:dragstart|stopPropagation={(e) => handleCategoryFolderDragStart(e, item.id)}
			on:dragend={handleChannelDragEnd}
			on:contextmenu={(e) => handleChannelRightClick(e, item.channel)}
			use:longpress={{ onLongPress: (e) => handleChannelLongPress(e, item.channel) }}
		>
			{#snippet folderToggle()}
				<button class="category-toggle" type="button" aria-expanded={!collapsedCategories.has(item.id)} on:click={() => toggleCategory(item.id)}>
					<span class="category-chevron" aria-hidden="true"><Icon name="chevRight" size={14} /></span>
					<span class="category-folder-icon" aria-hidden="true"><Icon name="folder" size={16} /></span>
					<span class="category-name">{item.channel.name}</span>
					<span class="w-count category-count" aria-hidden="true">{item.children.length}</span>
					<span class="sr-only">{$_('chan_sidebar.sr_folder', { values: { count: item.children.length, noun: item.children.length === 1 ? $_('chan_sidebar.word_channel_one') : $_('chan_sidebar.word_channel_many') } })}</span>
				</button>
			{/snippet}
			{#if isCompactSidebar}
				<Tooltip text={item.channel.name} placement="right" describe={false}>{@render folderToggle()}</Tooltip>
			{:else}
				{@render folderToggle()}
				{#if canCreateChannel}
					<Tooltip text={$_('sidebar.new_channel')}>
						<button class="w-ibtn category-add" type="button" aria-label={$_('chan_sidebar.new_channel_in', { values: { name: item.channel.name } })} on:click={() => openCreateForm('text', item.id)}><Icon name="plus" size={14} /></button>
					</Tooltip>
				{/if}
			{/if}
		</div>
		{#if !collapsedCategories.has(item.id)}
			<div
				class="category-channels"
				data-category-id={item.id}
				class:drop-target={autoExpandCategoryId === item.id}
			>
				<UnifiedChannelList channels={item.children} currentPlace={sidebarPlace} compact={isCompactSidebar} {threadChannelsByParent} {followedChannelIds} {liveWhiteboardChannelIds} {breakoutChannelsByParent} {connectedVoiceChannelIds} {runtimeActiveVoiceChannelId} {voiceDropTargetChannelId} {voicePresenceSince} {voiceDurationMode} {nowMs} reorderEnabled={canReorderChannels} {isChannelDragging} onChannelClick={handleChannelClick} onChannelButtonClick={handleChannelButtonClick} onVoiceChannelClick={handleVoiceChannelClick} onChannelRightClick={handleChannelRightClick} onChannelLongPress={handleChannelLongPress} onToggleChannelFollow={toggleChannelFollowState} onOpenChannelSettings={handleOpenChannelSettings} onShowPinnedMessages={handleShowPinnedMessages} onToggleListenChannel={handleToggleListenChannel} onOpenVoiceChannelWhiteboard={openVoiceChannelWhiteboard} {canDragVoiceMember} {canKickVoiceMember} {canMuteVoiceMember} onVoiceMemberDragStart={handleVoiceMemberDragStart} onVoiceMemberDragEnd={handleVoiceMemberDragEnd} onKickVoiceMember={handleKickVoiceMember} onVoiceChannelDragOver={handleVoiceChannelDragOver} onVoiceChannelDragLeave={handleVoiceChannelDragLeave} onVoiceChannelDrop={handleVoiceChannelDrop} onChannelDragStart={handleChannelDragStart} onChannelDragEnd={handleChannelDragEnd} />
			</div>
		{/if}
		{:else}
		<UnifiedChannelList channels={[item.channel]} currentPlace={sidebarPlace} compact={isCompactSidebar} {threadChannelsByParent} {followedChannelIds} {liveWhiteboardChannelIds} {breakoutChannelsByParent} {connectedVoiceChannelIds} {runtimeActiveVoiceChannelId} {voiceDropTargetChannelId} {voicePresenceSince} {voiceDurationMode} {nowMs} reorderEnabled={canReorderChannels} {isChannelDragging} onChannelClick={handleChannelClick} onChannelButtonClick={handleChannelButtonClick} onVoiceChannelClick={handleVoiceChannelClick} onChannelRightClick={handleChannelRightClick} onChannelLongPress={handleChannelLongPress} onToggleChannelFollow={toggleChannelFollowState} onOpenChannelSettings={handleOpenChannelSettings} onShowPinnedMessages={handleShowPinnedMessages} onToggleListenChannel={handleToggleListenChannel} onOpenVoiceChannelWhiteboard={openVoiceChannelWhiteboard} {canDragVoiceMember} {canKickVoiceMember} {canMuteVoiceMember} onVoiceMemberDragStart={handleVoiceMemberDragStart} onVoiceMemberDragEnd={handleVoiceMemberDragEnd} onKickVoiceMember={handleKickVoiceMember} onVoiceChannelDragOver={handleVoiceChannelDragOver} onVoiceChannelDragLeave={handleVoiceChannelDragLeave} onVoiceChannelDrop={handleVoiceChannelDrop} onChannelDragStart={handleChannelDragStart} onChannelDragEnd={handleChannelDragEnd} />
		{/if}
		</div>
	{/each}
		</div>
		{/if}

		{#if dropLine}
			<div
				class="drop-indicator-overlay"
				class:indented={dropLine.x > ROOT_LINE_X + 1}
				style="top:{dropLine.y}px; left:{dropLine.x}px;"
				aria-hidden="true"
			></div>
		{/if}
	</div>

	<CreateChannelForm
		{showCreateInput}
		canCreate={canCreateChannel}
		newChannelName={newChannelName}
		newChannelDescription={newChannelDescription}
		{newChannelType}
		forceSpoiler={newChannelForceSpoiler}
		notifyMe={newChannelNotify}
		onNotifyMeChange={(v) => (newChannelNotify = v)}
		aiNames={connectedAis}
		aiAccess={newChannelAi}
		onAiAccessChange={(v) => (newChannelAi = v)}
		access={newChannelAccess}
		onAccessChange={(v) => (newChannelAccess = v)}
		aiSpace={newChannelAiSpace}
		canMarkAi={ownerIsCreating}
		onAiSpaceChange={(v) => (newChannelAiSpace = v)}
		createError={createChannelError}
		{creatingChannel}
		{loreAvailable}
		categories={allCategories.map((c) => ({ id: c.id, name: c.name }))}
		folderChoice={createFolderChoice}
		newFolderName={createNewFolderName}
		onNameChange={(v) => {
			newChannelName = v;
			createChannelError = '';
		}}
		onDescriptionChange={(v) => (newChannelDescription = v)}
		onTypeChange={(v) => {
			newChannelType = v;
			createChannelError = '';
			if (v === 'category') {
				createFolderChoice = 'none';
				createNewFolderName = '';
			}
		}}
		onForceSpoilerChange={(v) => {
			newChannelForceSpoiler = v;
		}}
		onFolderChoiceChange={(v) => {
			createFolderChoice = v;
			if (v !== '__new__') createNewFolderName = '';
		}}
		onNewFolderNameChange={(v) => (createNewFolderName = v)}
		onSubmit={handleCreateChannel}
		onCancel={closeCreateForm}
	/>

	<ContextMenu open={showContextMenu && !!contextMenuChannel} x={contextMenuPosition.x} y={contextMenuPosition.y} items={channelMenuItems} ariaLabel={$_('sidebar.channel_actions')} headerLabel={contextMenuChannel ? (((contextMenuChannel.type as string | undefined) === 'category' || contextMenuChannel.type === 'voice') ? contextMenuChannel.name : `#${contextMenuChannel.name}`) : null} on:close={closeContextMenu} />
	<VoiceUserCard {runtimeActiveVoiceChannelId} {voiceChannels} {voiceDurationMode} onToggleListenChannel={handleToggleListenChannel} onTransmitModeChange={handleTransmitModeChange} onSetVoiceDurationMode={setVoiceDurationMode} onLeaveVoice={handleLeaveVoice} />
	<ProfileCard {sidebarWidth} compact={isCompactSidebar} on:openProfilePopout={openOwnProfilePopout} on:openSettings={() => dispatch('openSettings')} />

	{#if glimpseChannelId && glimpseChannel}
		<div
			class="channel-glimpse-popout channel-glimpse-fixed w-pop"
			bind:this={glimpsePopover}
			style="left:{glimpsePosition.x}px; top:{glimpsePosition.y}px;"
			transition:fly={{ x: 8, duration: 140 }}
		>
			<div class="channel-glimpse-header">
				<div>
					<button
						type="button"
						class="channel-glimpse-name"
						on:click={() => handleChannelClick(glimpseChannel.id)}
						title={$_('chan_sidebar.open_channel', { values: { name: glimpseChannel.name } })}
					>
						#{glimpseChannel.name}
					</button>
					{#if !glimpseLive}<small>{glimpseChannelMessages.length > 0 ? $_('chan_sidebar.n_recent', { values: { count: glimpseChannelMessages.length } }) : glimpseHydrated ? $_('chan_sidebar.no_recent') : $_('chan_sidebar.loading')}</small>{/if}
				</div>
				<button
					type="button"
					class="channel-glimpse-follow-btn w-btn w-btn--sm"
					aria-pressed={followedChannelIds.has(glimpseChannel.id)}
					on:click|stopPropagation={(event) => toggleChannelFollowState(glimpseChannel.id, event)}
					title={followedChannelIds.has(glimpseChannel.id) ? $_('chan_sidebar.unfollow_channel') : $_('chan_sidebar.follow_channel')}
				>
					{followedChannelIds.has(glimpseChannel.id) ? $_('chan_sidebar.following') : $_('chan_sidebar.follow')}
				</button>
			</div>
			{#if glimpseLive}
				<p class="channel-glimpse-empty">{$_('live.promise')}</p>
			{:else if glimpseChannelMessages.length > 0}
				<div class="channel-glimpse-messages" bind:this={glimpseMessagesEl}>
					{#each glimpseChannelMessages as message, messageIndex (message.id || message.clientMessageId || `glimpse-${messageIndex}`)}
						<div class="channel-glimpse-message">
							<div class="channel-glimpse-meta">
								<strong>{message.user}</strong>
								<span>{formatGlimpseTime(message.timestamp)}</span>
							</div>
							<p>{$inFewWords(message, glimpseChannel.id).words}</p>
						</div>
					{/each}
				</div>
			{:else if !glimpseHydrated}
				<p class="channel-glimpse-empty">{$_('chan_sidebar.loading_recent')}</p>
			{:else}
				<p class="channel-glimpse-empty">{$_('chan_sidebar.no_recent_messages')}</p>
			{/if}
		</div>
	{/if}
</nav>

{#if deleteChannelError}<div class="channel-delete-error" role="alert">{deleteChannelError}</div>{/if}
<BreakoutRoomsModal open={showBreakoutModal} channelName={breakoutTargetChannel?.name || ''} memberCount={breakoutTargetChannel ? getVoiceMembers(breakoutTargetChannel.id, $voiceChannelMembers).length : 0} onCreate={confirmCreateBreakoutRooms} onClose={() => { showBreakoutModal = false; }} />
<ConfirmDialog
	isOpen={showDeleteConfirm}
	title={deleteCopy.title}
	message={deleteCopy.message}
	confirmText={deletingChannel ? $_('chan_sidebar.deleting') : deleteCopy.confirm}
	secondaryText={deleteCopy.secondary}
	variant="danger"
	onConfirm={confirmDeleteChannel}
	onSecondary={() => void confirmDeleteChannelPreserveChildren()}
	onCancel={() => { if (!deletingChannel) showDeleteConfirm = false; }}
/>
{#if InviteFriend}<InviteFriend onclose={() => (InviteFriend = null)} />{/if}
<PinnedMessagesModal bind:isOpen={showPinnedModal} channelId={selectedChannelForPinned} />
<UserPopout user={$currentUser} bind:isOpen={showOwnProfilePopout} anchorElement={ownProfilePopoutAnchor} isOwnProfile={true} on:close={() => (showOwnProfilePopout = false)} />
{#if showChannelSettingsModal && selectedChannelForSettings && ChannelSettingsModal}
	<svelte:component this={ChannelSettingsModal} channel={selectedChannelForSettings} {canTogglePersistMessages} {canManageVoiceSettings} canSetOwnerOnlySpeakers={$currentUser?.highestRole === 'owner'} on:save={handleSaveChannelSettings} on:delete={handleDeleteFromSettings} on:close={() => (showChannelSettingsModal = false)} />
{/if}
