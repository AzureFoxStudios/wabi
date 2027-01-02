<script lang="ts">
	import { onMount, onDestroy, setContext, tick, createEventDispatcher } from 'svelte';
	import { get, readable } from 'svelte/store';
	import {
		channelMessagesStore,
		channels,
		currentChannel,
		typingUsers,
		currentUser,
		users,
		getDMOtherUser,
		userLookup,
		loadOlderHistory,
		loadHistory,
		joinChannel,
		markChannelAsRead,
		channelHasMoreHistory,
		channelHistoryLoading,
		channelHasNewerHistory,
		channelMissedMessages,
		channelHistoryFailed,
		loadLatestHistory,
		loadOlderMessages,
		channelLoadingOlder,
		voiceChannelMembers,
		type Message,
		type User,
		type Channel
	} from '$lib/socket';
	import { NO_ROOM_YET } from '$lib/channelStore';
	import { holdOwnBox } from '$lib/composerHandoff';
	import { followGrowth } from '$lib/actions/followGrowth';
	import { isOwnMessage } from '$lib/messageDelivery';
	import { channelFirstUnread, channelUnreadCounts, forgetFirstUnread } from '$lib/messageStore';
	import { onSentAway } from '$lib/historyRuns';
	import { goInto, goOutOf, visitOver } from '$lib/liveVisit';
	import { layoutStore } from '$lib/layoutStore';
	import { isMobile } from '$lib/layoutStoreStates';
	import { activeVoiceChannel, callMode, isInCall, listeningVoiceChannels } from '$lib/callingStateStores';
	import VideoBackground from './VideoBackground.svelte';
	import { _ } from '$lib/i18n';
	import { animationPassStore } from '$lib/animationPass';
	import { getAuthToken, isTemporaryGuestSession } from '$lib/authSession';
	import { paymentAccessStore, refreshPaymentAccess } from '$lib/payments/paymentAccessStore';
	import ConversationPayment from '$lib/payments/ConversationPayment.svelte';
	import { displayEnhancementSettingsStore } from '$lib/displayEnhancements';
	import { getSearchEngineProvider, openExternalSearch } from '$lib/searchEngineJump';
	import { currentChatSurface } from '$lib/whiteboard/whiteboardSurface';
	import { activeWorkspaceView } from '$lib/workspaceNavigationState';
	import { isLiveRoom, isRoutedChannelType, isTextLikeChannelType } from '$lib/channelTypes';
	import { isLiveRetention } from '../../../../shared/messageRetention.js';
	import { liveRenderWindow } from '$lib/liveRenderWindow';
	import Icon from './ui/Icon.svelte';
	import ChannelModePlaceholder from './ChannelModePlaceholder.svelte';
	import ChatComposer from './chat/ChatComposer.svelte';
	import FileDropOverlay from './chat/FileDropOverlay.svelte';
	import LiveDoor from './live/LiveDoor.svelte';
	import LiveRoomBar from './live/LiveRoomBar.svelte';
	import { fileDropZone } from './chat/fileDropZone';
	// Row A of the stage masthead (StageBar) shows the channel header and owns the search field;
	// this stream filters by its query and reports the result facts back.
	import { chatSearch, chatStageInfo, resetChatSearch, setChatSearchQuery } from './chat/ChatHeader.svelte';
	import ChatMessagesPane from './chat/ChatMessagesPane.svelte';
	import { filterMessages, getChannelHistoryFlags, waitForHistoryIdle } from './chat/search';
	import { formatTypingUsers, getVisibleTypingUsers } from './chat/typing';
	import { channelPaneInTransition, channelPaneOutTransition } from './chat/transitions';
	import { showNewest, stillFollows } from '$lib/messageViewport';
	import { keepAround, showMessage } from '$lib/messagePagination';
	import { createHistoryReader } from '$lib/historyView';
	import { latestStored } from '$lib/historyWindow';
	import { channelPins, pinnedIn } from '$lib/channelPins';
	import { followProjectCards, NO_CARDS } from '$lib/projectCards';
	import { followProjectNews, NO_NEWS } from '$lib/projectNews/news';
	import { lookBack, meetingBook, meetingsIn, onScreen, questionsIn } from '$lib/meetings/book';
	import { DAY, inStream, type Meeting } from '$lib/meetings/meeting';
	import { meetingRow } from '$lib/meetings/later';
	import type { Question } from '$lib/meetings/question';
	import { roomToHopInto } from '$lib/meetings/hopIn';
	import MeetingLine from '$lib/meetings/MeetingLine.svelte';

	const dispatch = createEventDispatcher();
	holdOwnBox();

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

	$: chatSurface = companion ? 'messages' : $currentChatSurface;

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

	// Reading back: this view of the room has rows of its own and says where its reader is.
	$: channelPages = channelUsesChatStream && !isLiveRetention(currentChannelData?.autoDeleteAfter);
	const historyReader = createHistoryReader({
		center: surface !== 'companion',
		container: () => chatContainer,
		following: () => followLatestMessages,
		follow: (latest) => { followLatestMessages = latest; },
		gathers: () => Boolean(searchInput.trim()),
		endSearch
	});
	/** Whose rows are shown: this view's own, or the latest end of a room that has no pages. */
	let historyKey = '';
	$: historyKey = historyReader.read(channelPages ? viewChannelId : '') || viewChannelId;
	onDestroy(() => historyReader.stop());

	// Scoped per-channel store: re-emits only when THIS channel's array
	// changes (god-store fix) — other channels' traffic no longer recomputes
	// the message list / pinned filter chain below.
	$: messagesForChannel = channelMessagesStore(historyKey);
	$: messages = $messagesForChannel || [];
	$: missedMessages = $channelMissedMessages[historyKey] || 0;
	$: pinnedMessages = pinnedIn(messages, $channelPins[viewChannelId]);
	$: currentChannelData = $channels.find(ch => ch.id === viewChannelId);
	$: channelDisplayName = currentChannelData?.name || viewChannelId;

	$: isDMChannel = currentChannelData?.type === 'dm';
	$: isGroupChannel = currentChannelData?.type === 'group';
	$: currentChannelType = (currentChannelData?.type || 'text') as string;
	// The Welcome board is a page: nothing written there would be shown.
	$: channelUsesChatStream = (isTextLikeChannelType(currentChannelType) && currentChannelType !== 'reception')
		|| ((currentChannelType === 'planning' || currentChannelType === 'lore') && projectChannelMode === 'chat');
	// A project's Discussion shows the cards being made beside what is being said.
	const noProjectCards = readable(NO_CARDS);
	const noProjectNews = readable(NO_NEWS);
	$: discussionProjectId = projectChannelMode === 'chat' ? viewChannelId : '';
	$: projectCards = discussionProjectId ? followProjectCards(discussionProjectId) : noProjectCards;
	$: projectNews = discussionProjectId ? followProjectNews(discussionProjectId) : noProjectNews;
	// Meetings of this room. The server cannot read a private chat, so there are none in it.
	$: hasMeetings = channelUsesChatStream && !isLiveChannel && !isDMChannel && !isGroupChannel && $meetingBook.available !== false;
	$: roomMeetings = hasMeetings ? meetingsIn($meetingBook, viewChannelId) : [];
	// They come in together with what draws them, so that nothing jumps.
	$: roomQuestions = hasMeetings ? questionsIn($meetingBook, viewChannelId) : [];
	$: if (roomMeetings.length || roomQuestions.length) meetingRow.bring();
	$: streamMeetings = !$meetingRow ? [] : [...inStream(roomMeetings, messages.length ? Number(messages[0].timestamp) : undefined, Date.now()), ...roomQuestions];
	// Whoever reads back past yesterday also sees the meetings of that time.
	$: if (hasMeetings && $meetingBook.available && messages.length && Number(messages[0].timestamp) < Date.now() - DAY) void lookBack(viewChannelId).catch(() => {});
	$: mayMakeMeeting = hasMeetings && $meetingBook.available === true && Boolean($currentUser) && !isTemporaryGuestSession();
	// The lightest way to meet: no hour, no answers. A private chat has its own call button.
	$: hopRoom = channelUsesChatStream && !isDMChannel && !isGroupChannel ? roomToHopInto(viewChannelId, $channels, $voiceChannelMembers) : null;
	$: hopInto = hopRoom && hopRoom.id !== $activeVoiceChannel?.id && !$listeningVoiceChannels.includes(hopRoom.id) ? hopRoom : null;
	/** A form: null for a new meeting. Undefined: no form. */
	let meetingForm: Meeting | null | undefined;
	let showMeetings: false | 'ahead' | 'back' = false;
	/** The question whose week is being marked. It can be answered by others meanwhile, or be gone. */
	let marking = '';
	$: markingNow = marking ? roomQuestions.find((question) => question.meetingId === marking) : undefined;
	$: if (viewChannelId) { meetingForm = undefined; showMeetings = false; marking = ''; }
	let leaveMeetings = () => {};
	$: { leaveMeetings(); leaveMeetings = hasMeetings ? onScreen(viewChannelId) : () => {}; }
	onDestroy(() => leaveMeetings());
	const markHours = (question: Question) => { showMeetings = false; meetingForm = undefined; marking = question.meetingId; };
	setContext('mark-hours', markHours);
	setContext('change-meeting', (meeting: Meeting) => { showMeetings = false; meetingForm = meeting; });
	// A room set to Live has a door that says nothing is saved. Behind it is the ordinary chat.
	$: isLiveChannel = channelUsesChatStream && isLiveRoom(currentChannelData);
	/** The live room this view is inside of. Another room starts at its own door. */
	let insideOf = '';
	$: if (insideOf && insideOf !== viewChannelId) { goOutOf(insideOf); insideOf = ''; }
	else if (insideOf && currentChannelData && currentChannelData.autoDeleteAfter !== undefined && !isLiveRoom(currentChannelData)) { visitOver(insideOf); insideOf = ''; }
	$: atLiveDoor = isLiveChannel && insideOf !== viewChannelId;
	/** At the door nothing is asked for (channelStore.ts). A room that stops being live there is asked like any other. */
	let doorOf = '';
	$: if (atLiveDoor) doorOf = viewChannelId;
	else if (doorOf) {
		const room = doorOf;
		doorOf = '';
		if (room === viewChannelId && !insideOf && currentChannelData && !isLiveRoom(currentChannelData)) void joinChannel(room);
	}
	async function enterLive(): Promise<void> {
		const room = viewChannelId;
		insideOf = room;
		const admitted = goInto(room);
		await scrollToBottom(true);
		if (!$isMobile) chatComposer?.focus();
		// Not let in: they have read why, and stand at the door again.
		if (!(await admitted) && insideOf === room) await leaveLive();
	}
	async function leaveLive(): Promise<void> {
		goOutOf(insideOf);
		insideOf = '';
		await tick();
		chatContainer?.querySelector<HTMLElement>('.live-door button')?.focus();
	}
	onDestroy(() => { if (insideOf) goOutOf(insideOf); });
	onDestroy(onSentAway((room) => { if (room === insideOf) { goOutOf(room); insideOf = ''; } }));
	$: dmCallTargetUser = getDMOtherUser(currentChannelData, $currentUser, $userLookup);
	$: paymentTargetLabel = (() => {
		if (isDMChannel && dmCallTargetUser?.username) return $_('qrp.conv_with', { values: { name: dmCallTargetUser.username } });
		if (isGroupChannel) return channelDisplayName;
		return channelDisplayName ? `#${channelDisplayName}` : viewChannelId;
	})();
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

	// ── Payments ────────────────────────────────────────────────────────────────
	let paymentSheet: ConversationPayment;
	$: paymentButtonEnabled = Boolean($currentUser?.dbUserId) && Boolean(getAuthToken()) && $paymentAccessStore.loaded && $paymentAccessStore.canCreate;
	$: if ($currentUser?.dbUserId) void refreshPaymentAccess();

	// ── Composer bindings ───────────────────────────────────────────────────────
	let chatComposer: ChatComposer;
	let replyingTo: Message | null = null;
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
	// The query lives in the masthead's search store (StageBar row A); read it here. A live room has no
	// search field, so words left in it from the room before must not hide what is said.
	$: searchInput = companion || isLiveChannel ? '' : $chatSearch.query;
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

	function getWorkingSetLimit(live: boolean, room = currentChannelData): number {
		// A search looks through everything that was gathered for it.
		if (searchInput.trim()) return Number.POSITIVE_INFINITY;
		if (live) return liveRenderWindow();
		if (room?.persistMessages) return MESSAGE_WORKING_SET_LIMIT_PERSISTENT_IDLE;
		return MESSAGE_WORKING_SET_LIMIT_EPHEMERAL;
	}

	// The search is over: what it gathered is let go again before the whole stream is drawn.
	let searchedKey = '';
	$: if (searchInput.trim()) searchedKey = historyKey;
	else if (searchedKey) {
		const key = searchedKey;
		searchedKey = '';
		keepAround(key, null);
		// The results stood elsewhere in the room; the stream goes on at its end.
		if (key === historyKey) { followLatestMessages = true; void scrollToBottom(true); }
	}
	/** A result, shown among the messages it stands in. */
	const showResult = (messageId: string): void => showMessage(historyKey, messageId);
	function endSearch(): void {
		if (companion) return;
		searchedKey = '';
		setChatSearchQuery('');
	}

	$: filteredMessages = filterMessages(messages, searchInput, getWorkingSetLimit(isLiveChannel, currentChannelData));
	$: visibleTypingUsers = getVisibleTypingUsers($typingUsers[viewChannelId] || [], $currentUser, $users as User[]);
	$: if (!searchInput.trim()) fullHistorySearchStatus = '';
	$: searchBackfillBusy =
		Boolean(searchInput.trim()) && Boolean(currentChannelData?.persistMessages) &&
		(($channelHistoryLoading[historyKey] || false) || ($channelLoadingOlder[viewChannelId] || false));
	$: {
		if (searchInput.trim() && canGatherHistory && viewChannelId && !isFullHistorySearchRunning) {
			const now = Date.now();
			if (now - lastSearchBackfillAt >= SEARCH_BACKFILL_THROTTLE_MS) {
				const { hasMoreServer, serverLoading, hasMoreArchive, archiveLoading } = getChannelHistoryFlags(historyKey);
				if (hasMoreServer && !serverLoading) { lastSearchBackfillAt = now; loadOlderHistory(historyKey); }
				else if (hasMoreArchive && !archiveLoading) { lastSearchBackfillAt = now; void loadOlderMessages(viewChannelId); }
			}
		}
	}

	async function scrollToBottom(force = false) {
		if (!force && !followLatestMessages) return;
		await tick();
		// Something may have asked for an older message meanwhile.
		if (!chatContainer || (!force && !followLatestMessages)) return;
		showNewest(chatContainer);
		followLatestMessages = true;
	}

	function handleConversationScroll(target: HTMLElement): void {
		followLatestMessages = stillFollows(target, followLatestMessages) && !$channelHasNewerHistory[historyKey];
		if (chatSurface === 'messages' && !searchInput.trim()) historyReader.scrolled(target);
	}

	$: if (viewChannelId && viewChannelId !== scrollChannelId) {
		scrollChannelId = viewChannelId;
		followLatestMessages = true;
		void scrollToBottom(true);
	}
	// What this person sends is shown to them, also from further up.
	let lastSeenNewest = '';
	$: {
		const newest = messages.at(-1), key = `${historyKey}|${newest?.clientMessageId ?? newest?.id ?? ''}`;
		if (key !== lastSeenNewest) {
			const sameRoom = lastSeenNewest.startsWith(`${historyKey}|`);
			lastSeenNewest = key;
			// One that was refused earlier only comes last again when the one behind it has arrived.
			if (sameRoom && newest && newest.deliveryState && newest.deliveryState !== 'failed' && isOwnMessage(newest, $currentUser) && !$channelHasNewerHistory[historyKey]) followLatestMessages = true;
		}
	}
	$: if (messages.length || pinnedMessages.length || streamMeetings.length || $projectCards.cards.length || $projectNews !== NO_NEWS) void scrollToBottom();
	// A post that gets an answer moves down. Whoever reads further up stays where they are.
	$: if ($projectNews !== NO_NEWS || $projectCards !== NO_CARDS || streamMeetings.length) void holdPlace();
	async function holdPlace(): Promise<void> {
		const putBack = historyReader.hold();
		await tick();
		putBack();
	}

	async function runFullHistorySearchBackfill(): Promise<void> {
		if (!searchInput.trim() || !canGatherHistory || !viewChannelId) return;
		if (isFullHistorySearchRunning) return;
		const channelId = viewChannelId;
		const key = historyKey;
		const querySnapshot = searchInput.trim();
		isFullHistorySearchRunning = true;
		fullHistorySearchAbortRequested = false;
		fullHistorySearchPagesLoaded = 0;
		fullHistorySearchStatus = get(_)('chat.search.status.scanning');
		try {
			// Somebody far back holds a part from the middle: a search begins at the latest message.
			if ($channelHasNewerHistory[key]) { loadLatestHistory(key); await waitForHistoryIdle(key); }
			for (let i = 0; i < MAX_FULL_HISTORY_SEARCH_PAGES; i += 1) {
				if (fullHistorySearchAbortRequested) { fullHistorySearchStatus = get(_)('chat.search.status.stopped'); return; }
				if (historyKey !== key || searchInput.trim() !== querySnapshot) { fullHistorySearchStatus = get(_)('chat.search.status.changed'); return; }
				const flags = getChannelHistoryFlags(key);
				if (flags.serverLoading || flags.archiveLoading) { await waitForHistoryIdle(key); continue; }
				if ($channelHistoryFailed[key] && fullHistorySearchPagesLoaded > 0) { fullHistorySearchStatus = get(_)('messages.pagination.failed_older'); return; }
				if (flags.hasMoreServer) { loadOlderHistory(key); fullHistorySearchPagesLoaded += 1; }
				else if (flags.hasMoreArchive) { await loadOlderMessages(channelId); fullHistorySearchPagesLoaded += 1; }
				else { fullHistorySearchStatus = get(_)('chat.search.status.loaded'); return; }
				await waitForHistoryIdle(key);
				await tick();
			}
			fullHistorySearchStatus = get(_)('chat.search.status.limit');
		} finally { isFullHistorySearchRunning = false; }
	}

	/** There is more of this room to search than what is loaded. */
	$: canGatherHistory = Boolean(currentChannelData?.persistMessages) || isFullHistorySearchRunning || ($channelHasMoreHistory[historyKey] ?? false);

	function toggleFullHistorySearchBackfill(): void {
		if (isFullHistorySearchRunning) { fullHistorySearchAbortRequested = true; return; }
		void runFullHistorySearchBackfill();
	}

	function searchCurrentQueryInBrowser(): void {
		if (!$displayEnhancementSettingsStore.googleSearchReplaceEnabled) return;
		openExternalSearch(searchInput, getSearchEngineProvider());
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
		void joinChannel(viewChannelId);
		if (!isLiveChannel) loadHistory(historyKey, { limit: 50 });
	}
	// Unread counts skip only the stage's channel, so a companion that is on screen and following
	// the newest message marks its own channel read.
	let companionReadKey = '';
	$: if (companion && viewChannelId && messages.length && followLatestMessages
		&& typeof document !== 'undefined' && document.visibilityState === 'visible'
		&& chatContainer?.getClientRects().length) {
		const readKey = `${viewChannelId}:${latestStored(messages)?.id ?? ''}`;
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

	{#if isLiveChannel && !atLiveDoor && chatSurface === 'messages'}<LiveRoomBar onLeave={() => void leaveLive()} />{/if}
	{#if (roomMeetings.length || roomQuestions.length) && chatSurface === 'messages'}
		<MeetingLine meetings={roomMeetings} questions={roomQuestions} me={$meetingBook.me} onmark={markHours} onopen={() => (showMeetings = 'ahead')} />
	{/if}

	<!-- TEMPORARY: DMs now render in center like channels -->
	<div
		class="messages"
		bind:this={chatContainer}
		use:followGrowth={() => followLatestMessages}
		class:surface-hidden={chatSurface !== 'messages' || (!companion && (currentChannelType === 'lore' || currentChannelType === 'planning') && $activeWorkspaceView === 'messages' && projectChannelMode === 'files')}
		on:scroll={(e) => handleConversationScroll(e.currentTarget)}
	>
		{#if atLiveDoor && currentChannelData}
			<LiveDoor channel={currentChannelData} onEnter={() => void enterLive()} />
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
				<div class="reception-page"><svelte:component this={module.default} /></div>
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
				projectCards={$projectCards}
				projectNews={$projectNews}
				meetings={streamMeetings}
				firstUnreadMessageId={companion ? null : ($channelFirstUnread[viewChannelId] ?? null)}
				{channelPaneAnimation}
				{searchBackfillBusy}
				currentChannelPersistMessages={canGatherHistory}
				historyKey={channelPages ? historyKey : ''}
				arriving={isLiveChannel && $channelHasMoreHistory[viewChannelId] === undefined}
				onShowResult={searchInput.trim() ? showResult : null}
				{isFullHistorySearchRunning}
				{fullHistorySearchPagesLoaded}
				{fullHistorySearchStatus}
				{visibleTypingUsers}
				{channelPaneInTransition}
				{channelPaneOutTransition}
				onRoomBeforeGoes={() => { void holdPlace(); void scrollToBottom(); }}
				{formatTypingUsers}
				onSearchCurrentQueryInBrowser={searchCurrentQueryInBrowser}
				onToggleFullHistorySearchBackfill={toggleFullHistorySearchBackfill}
				onReply={handleReply}
				onQuickMention={handleQuickMention}
				onOpenSettings={() => dispatch('openSettings')}
			/>
		{/if}
	</div>

		{#if $isMobile && !followLatestMessages && channelUsesChatStream && !atLiveDoor && chatSurface === 'messages'}
			<button
				type="button"
				class="mobile-jump-latest"
				on:click={() => {
					if ($channelHasNewerHistory[historyKey]) { loadLatestHistory(historyKey); return; }
					followLatestMessages = true;
					void scrollToBottom(true);
				}}
				aria-label={missedMessages ? $_('messages.jump_latest_label', { values: { count: missedMessages } }) : $_('dmconv.jump_latest')}
			>
				{missedMessages ? $_('messages.jump_latest_new', { values: { count: missedMessages } }) : $_('dmconv.latest')}<Icon name="chevDown" size={16} />
			</button>
		{/if}

		<!-- No field before the rooms have arrived, or where there is none: what was typed there went nowhere and was gone a moment later. -->
		{#if (currentChannelData || (viewChannelId && viewChannelId !== NO_ROOM_YET)) && channelUsesChatStream && !atLiveDoor && chatSurface === 'messages'}
			{#key `${$currentUser?.dbUserId || $currentUser?.id || ''}:${viewChannelId}`}
			<ChatComposer
				bind:this={chatComposer}
				{isDMChannel}
				channelId={viewChannelId}
				channelType={currentChannelData?.type ?? null}
				draftSurface={companion ? 'panel' : 'channel'}
				{paymentButtonEnabled}
				bind:replyingTo
				bind:isTextareaFocused
				onOpenPaymentSheet={(prefill) => void paymentSheet?.show(prefill)}
				{hopInto}
				onEarlierMeetings={hasMeetings && $meetingBook.available === true ? () => (showMeetings = 'back') : null}
				onMakeMeeting={mayMakeMeeting ? () => (meetingForm = null) : null}
			/>
			{/key}
		{/if}
	</div>

	<!-- Loaded when somebody asks for it. -->
	{#if showMeetings}
		{#await import('$lib/meetings/MeetingsDialog.svelte') then module}
			<svelte:component this={module.default} channelId={viewChannelId} back={showMeetings === 'back'} meetings={roomMeetings} questions={roomQuestions} me={$meetingBook.me} onmark={markHours} onclose={() => (showMeetings = false)} onchange={(meeting) => { showMeetings = false; meetingForm = meeting; }} />
		{/await}
	{/if}
	{#if meetingForm !== undefined}
		{#await import('$lib/meetings/MeetingForm.svelte') then module}
			<svelte:component this={module.default} channelId={viewChannelId} meeting={meetingForm} finds={$meetingBook.questions !== null} onasked={markHours} onclose={() => (meetingForm = undefined)} onearlier={() => { meetingForm = undefined; showMeetings = 'back'; }} />
		{/await}
	{/if}

	{#if markingNow}
		{#await import('$lib/meetings/TimesForm.svelte') then module}
			<svelte:component this={module.default} question={markingNow} me={$meetingBook.me} onclose={() => (marking = '')} />
		{/await}
	{/if}

		{#key viewChannelId}
		<ConversationPayment
			bind:this={paymentSheet}
			channelId={viewChannelId}
			label={paymentTargetLabel}
			kind={isDMChannel ? 'dm' : isGroupChannel ? 'group' : 'channel'}
			onManageConnections={() => dispatch('openSettings', { paymentSurface: 'connections' })}
		/>
		{/key}
