<script lang="ts">
	import { confirmAction, splitQuestion } from '$lib/confirm';
	import { onMount, onDestroy, tick, createEventDispatcher } from 'svelte';
	import { get } from 'svelte/store';
	import { showToast } from '$lib/toast';
	import { deletionModeEnabled as deletionModeStore } from '$lib/moderationDeleteMode';
	import {
		channelMessagesStore,
		channels,
		currentChannel,
		typingUsers,
		sendMessage,
		currentUser,
		users,
		serverMembers,
		dmPanelSignal,
		createDM,
		getDMChannelIdForUser,
		getDMOtherUser,
		userLookup,
		loadOlderHistory,
		loadHistory,
		joinChannel,
		markChannelAsRead,
		channelHasMoreHistory,
		channelHistoryLoading,
		channelHasNewerHistory,
		channelHistoryFailed,
		loadNewerHistory,
		loadLatestHistory,
		loadOlderMessages,
		channelLoadingOlder,
		pinChannel,
		unpinChannel,
		type Message,
		type User,
		type Channel
	} from '$lib/socket';
	import { channelFirstUnread, channelUnreadCounts, forgetFirstUnread } from '$lib/messageStore';
	import { todos, projects, calendarEvents, diaryEntries } from '$lib/business/store';
	import { layoutStore } from '$lib/layoutStore';
	import { isMobile } from '$lib/layoutStoreStates';
	import { isInCall } from '$lib/callingStateStores';
	import VideoBackground from './VideoBackground.svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { animationPassStore } from '$lib/animationPass';
	import { getAuthToken } from '$lib/authSession';
	import { paymentAccessStore, refreshPaymentAccess } from '$lib/payments/paymentAccessStore';
	import { displayEnhancementSettingsStore } from '$lib/displayEnhancements';
	import { getSearchEngineProvider, openExternalSearch } from '$lib/searchEngineJump';
	import { openFullMapTab } from '$lib/mapWorkspace';
	import { openModelViewportSurface } from '$lib/modelViewportTab';
	import { openReaderSurface } from '$lib/readerWorkspace';
	import { pushLocalDirectionsCard } from '$lib/directionsAssist';
	import { currentChatSurface } from '$lib/whiteboard/whiteboardSurface';
	import { activeWorkspaceView } from '$lib/workspaceNavigationState';
	import { isRoutedChannelType, isTextLikeChannelType } from '$lib/channelTypes';
	import { isLiveRetention } from '../../../../shared/messageRetention.js';
	import ChannelModePlaceholder from './ChannelModePlaceholder.svelte';
	import ChatComposer from './chat/ChatComposer.svelte';
	import FileDropOverlay from './chat/FileDropOverlay.svelte';
	import { fileDropZone } from './chat/fileDropZone';
	// Row A of the stage masthead (StageBar) shows the channel header and owns the search field;
	// this stream filters by its query and reports the result facts back.
	import { chatSearch, chatStageInfo, resetChatSearch, setChatSearchQuery } from './chat/ChatHeader.svelte';
	import ChatMessagesPane from './chat/ChatMessagesPane.svelte';
	import { executeChatCommand } from './chat/commandExecutor';
	import { filterMessages, getChannelHistoryFlags, waitForHistoryIdle } from './chat/search';
	import { formatTypingUsers, getVisibleTypingUsers } from './chat/typing';
	import { channelPaneInTransition, channelPaneOutTransition } from './chat/transitions';
	import { isNearMessageBottom } from '$lib/messageViewport';
	import { keepAround, registerHistoryView, showMessage } from '$lib/messagePagination';
	import { createHistoryView } from '$lib/historyView';
	import { channelPins, pinnedIn } from '$lib/channelPins';

	const dispatch = createEventDispatcher();

	/**
	 * Which channel this view shows. Center stage leaves it unset and follows the sidebar's
	 * selection (`currentChannel`). A companion (a docked channel, a floating panel, a detached
	 * window) passes its own id and never reads the global selection, so several channels can be
	 * open at once, each with its own stream, scroll position and composer draft.
	 */
	export let channelId: string | null | undefined = null;
	/** 'stage' owns the masthead search, whiteboard and project workspace; a 'companion' is the stream and composer only. */
	export let surface: 'stage' | 'companion' = 'stage';
	const instanceId = Math.random().toString(36).slice(2, 8);
	$: companion = surface === 'companion';
	$: viewChannelId = channelId ?? $currentChannel;
	let PaymentSheetCmp: typeof import('$lib/payments/PaymentSheet.svelte').default | null = null;
	type SendChatMessage = (channelId: string, text: string, type: string, opts?: Record<string, unknown>) => void;
	const sendChatMessage = sendMessage as unknown as SendChatMessage;
	const resolveDmChannelId = "" as unknown as (u: User | null, t: User) => string;
	const openExistingDmSignal = dmPanelSignal as unknown as { set(v: { channelId: string; otherUser: User }): void };

	$: chatSurface = companion ? 'messages' : $currentChatSurface;
	$: if (paymentSheetOpen && !PaymentSheetCmp) void import('$lib/payments/PaymentSheet.svelte').then((module) => (PaymentSheetCmp = module.default));

	// The Project workspace owns the visible Board / Wiki / Discussion navigation.
	// Keep this local mode so the ordinary channel stream and composer render only
	// while Discussion is selected.
	let projectChannelMode: 'files' | 'chat' = 'files';
	// A companion tells the channel-kind views which channel to read; the stage lets them follow the selection.
	$: kindProps = companion ? { channelId: viewChannelId } : {};
	$: draftProps = companion ? { draftSurface: 'panel' } : {};
	$: if (currentChannelType !== 'lore' && currentChannelType !== 'planning') projectChannelMode = 'files';
	// A companion has no Project workspace to switch from, so a project channel shows its Discussion.
	else if (companion) projectChannelMode = 'chat';

	function setProjectChannelMode(mode: 'files' | 'chat'): void {
		projectChannelMode = mode;
	}

	// Scoped per-channel store: re-emits only when THIS channel's array
	// changes (god-store fix) — other channels' traffic no longer recomputes
	// the message list / pinned filter chain below.
	$: messagesForChannel = channelMessagesStore(viewChannelId);
	$: messages = $messagesForChannel || [];
	$: pinnedMessages = pinnedIn(messages, $channelPins[viewChannelId]);
	$: currentChannelData = $channels.find(ch => ch.id === viewChannelId);
	$: channelDisplayName = currentChannelData?.name || viewChannelId;

	$: isDMChannel = currentChannelData?.type === 'dm';
	$: isGroupChannel = currentChannelData?.type === 'group';
	$: currentChannelType = (currentChannelData?.type || 'text') as string;
	$: channelUsesChatStream = isTextLikeChannelType(currentChannelType)
		|| ((currentChannelType === 'planning' || currentChannelType === 'lore') && projectChannelMode === 'chat');
	$: isLiveChannel = isLiveRetention(currentChannelData?.autoDeleteAfter);
	$: dmCallTargetUser = getDMOtherUser(currentChannelData, $currentUser, $userLookup);
	let paymentTargetKind: 'channel' | 'dm' | 'group' | 'workspace' | null = null;
	$: paymentTargetLabel = (() => {
		if (isDMChannel && dmCallTargetUser?.username) return `DM with ${dmCallTargetUser.username}`;
		if (isGroupChannel) return channelDisplayName;
		return channelDisplayName ? `#${channelDisplayName}` : viewChannelId;
	})();
	$: paymentTargetKind = isDMChannel ? 'dm' : isGroupChannel ? 'group' : 'channel';
	$: channelPaneAnimation = (() => {
		const baseDuration = $animationPassStore.level === 'full' ? 340 : 250;
		const baseDistance = $animationPassStore.level === 'full' ? 34 : 22;
		return {
			enabled: $animationPassStore.enabled,
			preset: $animationPassStore.preset,
			duration: Math.max(0, Math.round(baseDuration * $animationPassStore.durationMultiplier)),
			distance: Math.max(0, Math.round(baseDistance * $animationPassStore.durationMultiplier))
		};
	})();

	// ── Payment modals ──────────────────────────────────────────────────────────
	let paymentSheetOpen = false;
	let paymentSheetOpenSeed = 0;
	let paymentSheetPrefillAmountInput: string | null = null;
	let paymentSheetPrefillDescription: string | null = '';
	let paymentSheetPrefillCustomerRef: string | null = '';
	$: paymentButtonEnabled = Boolean($currentUser?.dbUserId) && Boolean(getAuthToken()) && $paymentAccessStore.loaded && $paymentAccessStore.canCreate;
	$: if ($currentUser?.dbUserId) void refreshPaymentAccess();

	type PaymentSheetPrefill = { amountInput?: string | null; description?: string | null; customerRef?: string | null };

	function openPaymentSheet(prefill: PaymentSheetPrefill = {}): void {
		if (!paymentButtonEnabled) { showToast($_('ask.payments_sign_in'), 'info'); return; }
		paymentSheetPrefillAmountInput = typeof prefill.amountInput === 'string' && prefill.amountInput.trim().length > 0 ? prefill.amountInput.trim() : null;
		paymentSheetPrefillDescription = typeof prefill.description === 'string' ? prefill.description.trim() : '';
		paymentSheetPrefillCustomerRef = typeof prefill.customerRef === 'string' ? prefill.customerRef.trim() : '';
		paymentSheetOpenSeed += 1;
		paymentSheetOpen = true;
	}

	// ── Composer bindings ───────────────────────────────────────────────────────
	let chatComposer: ChatComposer;
	let replyingTo: Message | null = null;
	let composerVisible = true;
	let isTextareaFocused = false;

	function handleReply(message: Message) {
		replyingTo = message;
		chatComposer?.focus();
	}

	function handleQuickMention(message: Message) {
		chatComposer?.insertQuickMention(message.user);
	}

	// ── Drag and drop (chat/fileDropZone; the composer stages the files) ─────────
	// Dropped files join the ones already selected, as picked and pasted files do.
	let isDragging = false;
	const fileDrop = {
		accepts: () => Boolean(chatComposer),
		onActive: (active: boolean) => { isDragging = active; },
		onFiles: (files: File[]) => chatComposer?.receiveFiles(files, 'append')
	};

	// ── Search ──────────────────────────────────────────────────────────────────
	let chatContainer: HTMLElement;
	let followLatestMessages = true;
	let scrollChannelId = '';
	// The query lives in the masthead's search store (StageBar row A); read it here.
	$: searchInput = companion ? '' : $chatSearch.query;
	let filteredMessages: Message[] = [];
	const MESSAGE_WORKING_SET_LIMIT_EPHEMERAL = 600;
	const MESSAGE_WORKING_SET_LIMIT_PERSISTENT_IDLE = 1200;
	const SEARCH_BACKFILL_THROTTLE_MS = 700;
	let lastSearchBackfillAt = 0;
	let isFullHistorySearchRunning = false;
	let fullHistorySearchAbortRequested = false;
	let fullHistorySearchPagesLoaded = 0;
	let fullHistorySearchStatus = '';
	const MAX_FULL_HISTORY_SEARCH_PAGES = 80;
	let visibleTypingUsers: string[] = [];

	function getWorkingSetLimit(): number {
		// A search looks through everything that was gathered for it.
		if (searchInput.trim()) return Number.POSITIVE_INFINITY;
		if (currentChannelData?.persistMessages) return MESSAGE_WORKING_SET_LIMIT_PERSISTENT_IDLE;
		return MESSAGE_WORKING_SET_LIMIT_EPHEMERAL;
	}

	// The search is over: what it gathered is let go again before the whole stream is drawn.
	let searchedChannelId = '';
	$: if (searchInput.trim()) searchedChannelId = viewChannelId;
	else if (searchedChannelId) {
		const channelId = searchedChannelId;
		searchedChannelId = '';
		keepAround(channelId, null);
		// The results stood elsewhere in the room; the stream goes on at its end.
		if (channelId === viewChannelId) { followLatestMessages = true; void scrollToBottom(true); }
	}
	/** A result, shown among the messages it stands in. */
	const showResult = (messageId: string): void => showMessage(viewChannelId, messageId);
	function endSearch(): void {
		if (companion) return;
		searchedChannelId = '';
		setChatSearchQuery('');
	}

	$: filteredMessages = filterMessages(messages, searchInput, getWorkingSetLimit());
	$: visibleTypingUsers = getVisibleTypingUsers($typingUsers[viewChannelId] || [], $currentUser, $users as User[]);
	$: if (!searchInput.trim()) fullHistorySearchStatus = '';
	$: searchBackfillBusy =
		Boolean(searchInput.trim()) && Boolean(currentChannelData?.persistMessages) &&
		(($channelHistoryLoading[viewChannelId] || false) || ($channelLoadingOlder[viewChannelId] || false));
	$: {
		if (searchInput.trim() && currentChannelData?.persistMessages && viewChannelId && !isFullHistorySearchRunning) {
			const now = Date.now();
			if (now - lastSearchBackfillAt >= SEARCH_BACKFILL_THROTTLE_MS) {
				const { hasMoreServer, serverLoading, hasMoreArchive, archiveLoading } = getChannelHistoryFlags(viewChannelId);
				if (hasMoreServer && !serverLoading) { lastSearchBackfillAt = now; loadOlderHistory(viewChannelId); }
				else if (hasMoreArchive && !archiveLoading) { lastSearchBackfillAt = now; void loadOlderMessages(viewChannelId); }
			}
		}
	}

	async function scrollToBottom(force = false) {
		if (!force && !followLatestMessages) return;
		await tick();
		// Something may have asked for an older message meanwhile.
		if (!chatContainer || (!force && !followLatestMessages)) return;
		chatContainer.scrollTop = chatContainer.scrollHeight;
		followLatestMessages = true;
	}

	// Reading back: this view of the room says where its reader is (messagePagination.ts).
	$: channelPages = channelUsesChatStream && !isLiveChannel;
	const historyView = createHistoryView({
		container: () => chatContainer,
		following: () => followLatestMessages,
		follow: (latest) => { followLatestMessages = latest; },
		gathers: () => Boolean(searchInput.trim()),
		endSearch
	});
	let leaveHistory = () => {};
	let historyChannelId = '';
	$: if ((channelPages ? viewChannelId : '') !== historyChannelId) {
		historyChannelId = channelPages ? viewChannelId : '';
		leaveHistory();
		// The room before this one may have been read far back; this one starts at its end.
		if (historyChannelId) followLatestMessages = true;
		leaveHistory = historyChannelId ? registerHistoryView(historyChannelId, historyView) : () => {};
	}
	onDestroy(() => leaveHistory());

	let lastScrollTop = 0;
	/** Load on before the reader meets the end of the rows, in the direction they are going. */
	function loadAtEdges(target: HTMLElement): void {
		const up = target.scrollTop < lastScrollTop;
		const down = target.scrollTop > lastScrollTop;
		lastScrollTop = target.scrollTop;
		if (!channelPages || chatSurface !== 'messages' || searchInput.trim()) return;
		if ($channelHistoryLoading[viewChannelId] || $channelHistoryFailed[viewChannelId]) return;
		const near = Math.max(400, target.clientHeight);
		if (up && target.scrollTop < near && $channelHasMoreHistory[viewChannelId]) loadOlderHistory(viewChannelId);
		else if (down && target.scrollHeight - target.scrollTop - target.clientHeight < near && $channelHasNewerHistory[viewChannelId]) loadNewerHistory(viewChannelId);
	}

	function handleConversationScroll(target: HTMLElement): void {
		followLatestMessages = isNearMessageBottom(target) && !$channelHasNewerHistory[viewChannelId];
		loadAtEdges(target);
		// The composer is structural phone UI. Reading/scrolling messages must
		// never make the user hunt for the input box again.
		if ($isMobile) composerVisible = true;
	}

	$: if (viewChannelId && viewChannelId !== scrollChannelId) {
		scrollChannelId = viewChannelId;
		followLatestMessages = true;
		void scrollToBottom(true);
	}
	$: if (messages.length || pinnedMessages.length) void scrollToBottom();

	async function runFullHistorySearchBackfill(): Promise<void> {
		if (!searchInput.trim() || !canGatherHistory || !viewChannelId) return;
		if (isFullHistorySearchRunning) return;
		const channelId = viewChannelId;
		const querySnapshot = searchInput.trim();
		isFullHistorySearchRunning = true;
		fullHistorySearchAbortRequested = false;
		fullHistorySearchPagesLoaded = 0;
		fullHistorySearchStatus = get(_)('chat.search.status.scanning');
		try {
			// Somebody far back holds a part from the middle: a search begins at the latest message.
			if ($channelHasNewerHistory[channelId]) { loadLatestHistory(channelId); await waitForHistoryIdle(channelId); }
			for (let i = 0; i < MAX_FULL_HISTORY_SEARCH_PAGES; i += 1) {
				if (fullHistorySearchAbortRequested) { fullHistorySearchStatus = get(_)('chat.search.status.stopped'); return; }
				if (viewChannelId !== channelId || searchInput.trim() !== querySnapshot) { fullHistorySearchStatus = get(_)('chat.search.status.changed'); return; }
				const flags = getChannelHistoryFlags(channelId);
				if (flags.serverLoading || flags.archiveLoading) { await waitForHistoryIdle(channelId); continue; }
				if ($channelHistoryFailed[channelId] && fullHistorySearchPagesLoaded > 0) { fullHistorySearchStatus = get(_)('messages.pagination.failed_older'); return; }
				if (flags.hasMoreServer) { loadOlderHistory(channelId); fullHistorySearchPagesLoaded += 1; }
				else if (flags.hasMoreArchive) { await loadOlderMessages(channelId); fullHistorySearchPagesLoaded += 1; }
				else { fullHistorySearchStatus = get(_)('chat.search.status.loaded'); return; }
				await waitForHistoryIdle(channelId);
				await tick();
			}
			fullHistorySearchStatus = get(_)('chat.search.status.limit');
		} finally { isFullHistorySearchRunning = false; }
	}

	/** There is more of this room to search than what is loaded. */
	$: canGatherHistory = Boolean(currentChannelData?.persistMessages) || isFullHistorySearchRunning || ($channelHasMoreHistory[viewChannelId] ?? false);

	function toggleFullHistorySearchBackfill(): void {
		if (isFullHistorySearchRunning) { fullHistorySearchAbortRequested = true; return; }
		void runFullHistorySearchBackfill();
	}

	function searchCurrentQueryInBrowser(): void {
		if (!$displayEnhancementSettingsStore.googleSearchReplaceEnabled) return;
		openExternalSearch(searchInput, getSearchEngineProvider());
	}

	// ── Commands (provided as callback to ChatComposer) ─────────────────────────
	async function executeCommand(commandInput: string) {
		await executeChatCommand(commandInput, {
			currentChannel: viewChannelId, currentUser: $currentUser,
			users: $users as User[], serverMembers: $serverMembers as User[],
			channels: $channels, todos: $todos, calendarEvents: $calendarEvents,
			diaryEntries: $diaryEntries, projects: $projects, currentLocale: $currentLocale,
			paymentButtonEnabled, sendMessage: sendChatMessage, pinChannel, unpinChannel,
			setSearchInput: setChatSearchQuery,
			openReaderSurface, openModelViewportSurface, openFullMapTab,
			openPaymentSheet, dispatchLogout: () => dispatch('logout'),
			onToggleDeletionMode: async () => {
				const next = !get(deletionModeStore);
				if (next) {
					if (!(await confirmAction({ title: $_('ask.deletion_mode'), body: $_('ask.deletion_mode_body'), confirm: $_('ask.turn_on'), cancel: $_('common.cancel'), danger: true }))) return;
				}
				deletionModeStore.set(next);
				if (next) showToast?.('Deletion mode on — click a message to remove it. Esc exits.', 'info');
				else showToast?.('Deletion mode off.', 'info');
			},
			undefined, "": resolveDmChannelId,
			openExistingDM: (channelId, otherUser) => openExistingDmSignal.set({ channelId, otherUser }),
			pushLocalDirectionsCard,
			navigateTo: path => { window.location.href = path; }
		});
	}

	// ── Lifecycle ───────────────────────────────────────────────────────────────
	onMount(() => {
		scrollToBottom();
	});

	// Center stage is joined by switchChannel when the sidebar selection changes. A companion
	// names its own channel, so it joins the room and asks for history itself.
	let companionJoinedId = '';
	$: if (companion && viewChannelId && viewChannelId !== companionJoinedId) {
		companionJoinedId = viewChannelId;
		joinChannel(viewChannelId);
		loadHistory(viewChannelId, { limit: 50 });
	}
	// Unread counts skip only the stage's channel, so a companion that is on screen and following
	// the newest message marks its own channel read.
	let companionReadKey = '';
	$: if (companion && viewChannelId && messages.length && followLatestMessages
		&& typeof document !== 'undefined' && document.visibilityState === 'visible'
		&& chatContainer?.getClientRects().length) {
		const readKey = `${viewChannelId}:${messages[messages.length - 1]?.id ?? ''}`;
		if (readKey !== companionReadKey) {
			companionReadKey = readKey;
			markChannelAsRead(viewChannelId);
		}
	}

	// Opening a channel on the stage is reading it: its count clears, so the badge does not come
	// back on leaving. The "new" divider stays for this visit and goes when the reader moves on.
	let pageVisible = typeof document === 'undefined' || document.visibilityState === 'visible';
	function notePageVisibility() {
		pageVisible = document.visibilityState === 'visible';
	}
	$: if (!companion && viewChannelId && pageVisible && ($channelUnreadCounts[viewChannelId] || 0) > 0) {
		markChannelAsRead(viewChannelId, { keepDivider: true });
	}
	let dividerChannelId = '';
	$: if (!companion && viewChannelId !== dividerChannelId) {
		if (dividerChannelId) forgetFirstUnread(dividerChannelId);
		dividerChannelId = viewChannelId;
	}

	// What the masthead search shows about this stream: the result count, history backfill and
	// the full-history scan. Only text-like streams showing messages filter by the query.
	$: if (!companion) chatStageInfo.set({
		channelId: viewChannelId,
		searchable: channelUsesChatStream && !isLiveChannel && chatSurface === 'messages',
		resultCount: filteredMessages.length,
		backfillBusy: searchBackfillBusy,
		persistMessages: canGatherHistory,
		fullHistoryRunning: isFullHistorySearchRunning,
		fullHistoryPages: fullHistorySearchPagesLoaded,
		fullHistoryStatus: fullHistorySearchStatus,
		onSearchWeb: searchCurrentQueryInBrowser,
		onToggleFullHistory: toggleFullHistorySearchBackfill
	});
	// Leaving the stream ends its search, as it always did when the header lived in here.
	// A stream mounted meanwhile (a quick view switch) keeps what it published.
	onDestroy(() => {
		if (get(chatStageInfo)?.onSearchWeb !== searchCurrentQueryInBrowser) return;
		chatStageInfo.set(null);
		resetChatSearch();
	});

	onDestroy(() => {
		if (!companion && dividerChannelId) forgetFirstUnread(dividerChannelId);
	});

</script>

<svelte:document on:visibilitychange={notePageVisibility} />

<div
	class="chat-container"
	role="presentation"
	use:fileDropZone={fileDrop}
>
	{#if !companion}<VideoBackground />{/if}
	{#if isDragging}<FileDropOverlay />{/if}

	{#if chatSurface === 'whiteboard'}
		<div class="whiteboard-surface">
			{#await import('./WhiteboardTab.svelte') then module}
				<svelte:component this={module.default} channelId={viewChannelId} />
			{/await}
		</div>
	{/if}

	{#if !companion && (currentChannelType === 'lore' || currentChannelType === 'planning') && $activeWorkspaceView === 'messages'}
		<!-- Project channels ARE their view: the repo workspace is the default
		     surface, not a teaser card pointing at the server-wide hub.
		     Single occupant of the center stage — the messages pane below is
		     hidden while this renders (no sibling flex split). -->
		<div class="lore-channel-surface" class:discussion-mode={projectChannelMode === 'chat'}>
			{#await import('./ProjectWorkspace.svelte') then module}
				<svelte:component this={module.default} discussionAvailable discussionActive={projectChannelMode === 'chat'} onDiscussionChange={(active: boolean) => setProjectChannelMode(active ? 'chat' : 'files')} />
			{/await}
		</div>
	{/if}

	<!-- TEMPORARY: DMs now render in center like channels -->
	<div
		class="messages"
		bind:this={chatContainer}
		class:surface-hidden={chatSurface !== 'messages' || (!companion && (currentChannelType === 'lore' || currentChannelType === 'planning') && $activeWorkspaceView === 'messages' && projectChannelMode === 'files')}
		on:scroll={(e) => handleConversationScroll(e.currentTarget)}
	>
		{#if isLiveChannel}
			{#await import('./live/LiveChannelView.svelte') then module}
				<svelte:component this={module.default} channel={currentChannelData} />
			{/await}
		{:else if currentChannelType === 'gallery'}
			{#await import('./GalleryChannel.svelte') then module}
				<svelte:component this={module.default} {...kindProps} />
			{/await}
		{:else if currentChannelType === 'forum'}
			{#await import('./ForumChannel.svelte') then module}
				<svelte:component this={module.default} {...kindProps} {...draftProps} />
			{/await}
		{:else if currentChannelType === 'wiki'}
			{#await import('./WikiChannel.svelte') then module}
				<svelte:component this={module.default} {...kindProps} {...draftProps} />
			{/await}
		{:else if currentChannelType === 'reception' && !companion}
			{#await import('./ReceptionBoard.svelte') then module}
				<svelte:component this={module.default} />
			{/await}
		{:else if currentChannelType === 'reception'}
			<!-- The Welcome board reads the stage's channel, so a companion does not show it. -->
			<p class="companion-stage-only">{$_('chat.companion.stage_only')}</p>
		{:else if isRoutedChannelType(currentChannelType) && currentChannelType !== 'lore' && currentChannelType !== 'planning'}
			<ChannelModePlaceholder channel={currentChannelData} mode={currentChannelType as 'forum' | 'wiki' | 'stage'} />
		{:else}
			<ChatMessagesPane
				currentChannel={viewChannelId}
				messageDomScope={companion ? `companion-${instanceId}` : ''}
				{searchInput}
				{channelDisplayName}
				{filteredMessages}
				{pinnedMessages}
				firstUnreadMessageId={companion ? null : ($channelFirstUnread[viewChannelId] ?? null)}
				{channelPaneAnimation}
				{searchBackfillBusy}
				currentChannelPersistMessages={canGatherHistory}
				windowed
				onShowResult={searchInput.trim() ? showResult : null}
				{isFullHistorySearchRunning}
				{fullHistorySearchPagesLoaded}
				{fullHistorySearchStatus}
				{visibleTypingUsers}
				{channelPaneInTransition}
				{channelPaneOutTransition}
				{formatTypingUsers}
				onSearchCurrentQueryInBrowser={searchCurrentQueryInBrowser}
				onToggleFullHistorySearchBackfill={toggleFullHistorySearchBackfill}
				onReply={handleReply}
				onQuickMention={handleQuickMention}
				onOpenSettings={() => dispatch('openSettings')}
			/>
		{/if}
	</div>

		{#if $isMobile && !followLatestMessages && channelUsesChatStream && !isLiveChannel && chatSurface === 'messages'}
			<button
				type="button"
				class="mobile-jump-latest"
				on:click={() => {
					if ($channelHasNewerHistory[viewChannelId]) { loadLatestHistory(viewChannelId); return; }
					followLatestMessages = true;
					void scrollToBottom(true);
				}}
				aria-label="Jump to newest messages"
			>
				<span aria-hidden="true">↓</span> Newest
			</button>
		{/if}

		{#if channelUsesChatStream && !isLiveChannel && chatSurface === 'messages' && !($isMobile && $isInCall)}
			{#key `${$currentUser?.dbUserId || $currentUser?.id || ''}:${viewChannelId}`}
			<ChatComposer
				bind:this={chatComposer}
				{isDMChannel}
				channelId={viewChannelId}
				channelType={currentChannelData?.type ?? null}
				draftSurface={companion ? 'panel' : 'channel'}
				{paymentButtonEnabled}
				bind:replyingTo
				bind:composerVisible
				bind:isTextareaFocused
				onExecuteCommand={executeCommand}
				onOpenPaymentSheet={openPaymentSheet}
			/>
			{/key}
		{/if}
	</div>

		{#if PaymentSheetCmp}
		<svelte:component this={PaymentSheetCmp}
			isOpen={paymentSheetOpen}
			openSeed={paymentSheetOpenSeed}
			initialAmountInput={paymentSheetPrefillAmountInput}
			initialDescription={paymentSheetPrefillDescription}
			initialCustomerRef={paymentSheetPrefillCustomerRef}
			defaultTargetLabel={paymentTargetLabel}
			defaultTargetKind={paymentTargetKind}
			onClose={() => {
				paymentSheetOpen = false;
			}}
			onManageConnections={() => {
				paymentSheetOpen = false;
				dispatch('openSettings', { paymentSurface: 'connections' });
			}}
			defaultChannelId={viewChannelId}
		/>
		{/if}
