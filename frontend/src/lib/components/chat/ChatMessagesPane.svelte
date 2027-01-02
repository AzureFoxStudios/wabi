<script lang="ts">
	import { onDestroy } from 'svelte';
	import { _ } from '$lib/i18n';
	import { displayEnhancementSettingsStore } from '$lib/displayEnhancements';
	import { channelHasMoreHistory, channelHasNewerHistory, channelHistoryLoading, channels, currentUser, serverMembers, users, type Message, type User } from '$lib/socket';
	import { connected } from '$lib/socketConnectionState';
	import { joinChannel } from '$lib/channelStore';
	import { markNotOpened, roomsNotOpened } from '$lib/roomsNotOpened';
	import { inkFor } from '$lib/theme/identity';
	import { isPrivateConversationType } from '$lib/privacy/privacyState';
	import { composerPostingBlocked } from './composerPrivacy';
	import MessageList from '../MessageList.svelte';
	import { watchNotices } from '$lib/watchPresence';
	import PinnedMessages from '../PinnedMessages.svelte';
	import Icon from '../ui/Icon.svelte';
	import Skeleton from '../ui/Skeleton.svelte';
	import type { ChannelPaneAnimation } from './types';
	import { NO_CARDS, type ProjectCardsState } from '$lib/projectCards';
	import { NO_NEWS, type ProjectNews } from '$lib/projectNews/news';
	import type { Meeting } from '$lib/meetings/meeting';
	import { createTypingAnnouncer, typingSegments } from './typingRow';
	import AiSeenLine from './AiSeenLine.svelte';

	let WatchNoticeLineCmp: typeof import('../WatchNoticeLine.svelte').default | null = null;
	$: watchRuns = Boolean($watchNotices[currentChannel]?.running);
	$: if (watchRuns && !WatchNoticeLineCmp) void import('../WatchNoticeLine.svelte').then((m) => (WatchNoticeLineCmp = m.default));

	type PaneTransition = (node: Element, params: ChannelPaneAnimation) => unknown;

	export let currentChannel = '';
	export let messageDomScope = '';
	/** Whose rows these are, when the host reads back page by page (historyView.ts); empty for a room without pages. */
	export let historyKey = '';
	/** Somebody has just gone into a room without pages: its words are on their way. */
	export let arriving = false;
	export let onShowResult: ((messageId: string) => void) | null = null;
	export let searchInput = '';
	export let channelDisplayName = '';
	export let filteredMessages: Message[] = [];
	export let pinnedMessages: Message[] = [];
	export let firstUnreadMessageId: string | null = null;
	/** Only a project's Discussion has these. */
	export let projectCards: ProjectCardsState = NO_CARDS;
	export let projectNews: ProjectNews = NO_NEWS;
	export let meetings: Meeting[] = [];
	export let channelPaneAnimation: ChannelPaneAnimation;
	export let searchBackfillBusy = false;
	export let currentChannelPersistMessages = false;
	export let isFullHistorySearchRunning = false;
	export let fullHistorySearchPagesLoaded = 0;
	export let fullHistorySearchStatus = '';
	export let visibleTypingUsers: string[] = [];
	/** '#' for a channel; DM hosts pass another mark. Only read to tell a conversation from a
	 *  channel: the empty room is named in words, never by a glyph (§2.6). */
	export let emptyStateIcon = '#';
	/** What an empty room says; without words of its own it says what an empty channel says. */
	export let emptyStateSubtitle: string | null = null;
	export let emptyStateActionLabel: string | null = null;
	/** Whether there is a message box to go to. */
	export let canWrite = true;
	export let channelPaneInTransition: PaneTransition;
	export let channelPaneOutTransition: PaneTransition;
	/** The room before has faded and is taken out now, with the height it had above this one. */
	export let onRoomBeforeGoes: () => void = () => {};
	export let formatTypingUsers: (users: string[]) => string;
	export let onSearchCurrentQueryInBrowser: () => void;
	export let onToggleFullHistorySearchBackfill: () => void;
	export let onReply: (message: Message) => void;
	export let onQuickMention: (message: Message) => void;
	export let onOpenSettings: () => void;
	export let onFocusComposer: (() => void) | undefined = undefined;

	function focusComposer(): void {
		if (onFocusComposer) {
			onFocusComposer();
			return;
		}
		if (typeof document === 'undefined') return;
		const composer = document.querySelector<HTMLTextAreaElement>('.composer__field textarea');
		composer?.focus();
	}

	/** Nothing to write with here (an Announcement channel); the composer's place says why. */
	$: postingBlocked = composerPostingBlocked($channels.find((channel) => channel.id === currentChannel)?.type, $currentUser?.highestRole);

	// ---- an empty room says what is missing and what happens next (§7.16, §8.3)
	$: roomChannel = $channels.find((channel) => channel.id === currentChannel) ?? null;
	$: roomIsConversation = isPrivateConversationType(roomChannel?.type ?? null) || emptyStateIcon !== '#';
	$: roomName = channelDisplayName || roomChannel?.name || currentChannel;
	$: roomTopic = roomIsConversation ? '' : (roomChannel?.description || '').trim();
	// The first history fetch is not an empty room: skeleton rows until it answers (§7.16).
	$: historyLoading = (arriving && !notOpened) || Boolean($channelHistoryLoading[historyKey || currentChannel]);
	// Nor is one whose latest messages are gone while older ones are there.
	$: roomEmpty = filteredMessages.length === 0 && pinnedMessages.length === 0 && !searchInput && !(historyKey && ($channelHasMoreHistory[historyKey] || $channelHasNewerHistory[historyKey]));
	// Without a connection nobody knows whether the room is empty: skeleton rows, and after a moment words.
	let noSignal = false;
	let noSignalTimer: ReturnType<typeof setTimeout> | undefined;
	function watchSignal(waiting: boolean): void {
		clearTimeout(noSignalTimer);
		if (!waiting) noSignal = false;
		else if (!noSignal) noSignalTimer = setTimeout(() => (noSignal = true), 4000);
	}
	$: watchSignal(roomEmpty && !$connected);
	onDestroy(() => clearTimeout(noSignalTimer));
	// With a connection it takes the server's answer: on a weak signal a full room was called empty for seconds.
	// The server answers for an empty room too. When it refuses or says nothing, there is a button to try again.
	let answerTimer: ReturnType<typeof setTimeout> | undefined;
	function watchAnswer(room: string, waiting: boolean): void {
		clearTimeout(answerTimer);
		if (waiting) answerTimer = setTimeout(() => markNotOpened(room), 30_000);
	}
	$: unanswered = $channelHasMoreHistory[historyKey || currentChannel] === undefined;
	$: notOpened = unanswered && Boolean($roomsNotOpened[currentChannel]);
	$: watchAnswer(currentChannel, roomEmpty && $connected && unanswered && !notOpened);
	onDestroy(() => clearTimeout(answerTimer));

	// ---- typing row (§7.17): a 20px stamp, "Iris is writing", three dots; one polite
	// announcement per 10 seconds, read from words the row does not repeat to assistive tech.
	// The directories are arguments, so the stamp's ink updates when members load after typing
	// starts (a legacy `$:` only tracks the stores it names).
	function findPerson(name: string, members: User[], known: User[]): User | undefined {
		const key = name.toLowerCase();
		return members.find((user) => user.username?.toLowerCase() === key)
			|| known.find((user) => user.username?.toLowerCase() === key);
	}
	$: typingParts = typingSegments(visibleTypingUsers, (key, options) => $_(key, options));
	$: typingLead = visibleTypingUsers[0] ? findPerson(visibleTypingUsers[0], $serverMembers as User[], $users as User[]) : undefined;
	$: typingInitial = (visibleTypingUsers[0] || '').trim().charAt(0).toUpperCase();
	let typingAnnouncement = '';
	const typingAnnouncer = createTypingAnnouncer({ announce: (text) => (typingAnnouncement = text) });
	$: typingAnnouncer.update(visibleTypingUsers.length ? formatTypingUsers(visibleTypingUsers) : '');
	onDestroy(() => typingAnnouncer.dispose());
</script>

{#if $displayEnhancementSettingsStore.betterSearchPageEnabled && searchInput}
	<!-- One live region per fact, holding only words: the count (ChatHeader shows none while this
	     toolbar is on) and the full-history status. The buttons sit outside them. -->
	<div class="search-results-toolbar">
		<span class="search-toolbar-meta" role="status">
			{filteredMessages.length === 1
				? $_('chat.search.results_one', { values: { count: filteredMessages.length } })
				: $_('chat.search.results_many', { values: { count: filteredMessages.length } })}
		</span>
		{#if searchBackfillBusy}
			<span class="search-toolbar-meta">{$_('chat.search.loading_older')}</span>
		{/if}
		{#if $displayEnhancementSettingsStore.googleSearchReplaceEnabled}
			<button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click={onSearchCurrentQueryInBrowser}>
				<Icon name="externalLink" />
				Search on the web
			</button>
		{/if}
		{#if currentChannelPersistMessages}
			<!-- The label says what a press does ("Search full history" / "Stop (3)"), so this is a
			     plain button: a pressed toggle would need a name that never changes. -->
			<button
				type="button"
				class="w-btn w-btn--sm w-btn--quiet"
				on:click={onToggleFullHistorySearchBackfill}
			>
				{isFullHistorySearchRunning
					? $_('chat.search.stop', { values: { count: fullHistorySearchPagesLoaded } })
					: $_('chat.search.full_history')}
			</button>
		{/if}
		<!-- Present before it has anything to say, so the first status is announced; out of the
		     row's flow while empty. -->
		<span class="search-toolbar-meta" class:sr-only={!fullHistorySearchStatus} role="status">{fullHistorySearchStatus}</span>
	</div>
{/if}

{#key `${currentChannel}-${channelPaneAnimation.enabled ? channelPaneAnimation.preset : 'off'}`}
	<div
		class="messages-pane"
		in:channelPaneInTransition={channelPaneAnimation}
		out:channelPaneOutTransition={channelPaneAnimation}
		on:outroend={onRoomBeforeGoes}
	>
		{#if !searchInput}
			<PinnedMessages {pinnedMessages} channelId={currentChannel} />
		{/if}
		{#if WatchNoticeLineCmp && watchRuns}
			<svelte:component this={WatchNoticeLineCmp} channelId={currentChannel} />
		{/if}
		{#if roomEmpty && noSignal}
			<div class="stream-start stream-start--empty">
				<h2 class="stream-start__title">{roomName}</h2>
				<p class="stream-start__desc stream-start__next" role="status">{$_('messages.not_here_yet')}</p>
			</div>
		{:else if roomEmpty && (historyLoading || !$connected || (unanswered && !notOpened))}
			<div class="stream-older stream-older--first">
				<Skeleton variant="message" rows={3} label={$_('messages.pagination.loading')} />
			</div>
		{:else if roomEmpty && notOpened}
			<div class="stream-start stream-start--empty">
				<h2 class="stream-start__title">{roomName}</h2>
				<p class="stream-start__desc stream-start__next" role="status">{$_('messages.did_not_open')}</p>
				<div class="stream-start__actions">
					<button class="w-btn w-btn--sm" type="button" on:click={() => joinChannel(currentChannel)}>{$_('messages.pagination.try_again')}</button>
				</div>
			</div>
		{:else if roomEmpty}
			<!-- The start-of-channel block MessageList draws above the first message, for a room
			     that has none yet: the room's name, then what happens next, then its one action. -->
			<div class="stream-start stream-start--empty">
				{#if roomIsConversation}
					<p class="stream-start__kicker">{$_('messages.pagination.beginning')}</p>
					<h2 class="stream-start__title">{roomName}</h2>
				{:else}
					<p class="stream-start__kicker">{$_('messages.start_of', { values: { channel: roomName } })}</p>
					<h2 class="stream-start__title"><span class="stream-start__hash" aria-hidden="true">#</span>{roomName}</h2>
					{#if roomTopic}<p class="stream-start__desc">{roomTopic}</p>{/if}
				{/if}
				{#if !postingBlocked}
				<p class="stream-start__desc stream-start__next">{emptyStateSubtitle ?? $_('messages.empty_channel')}</p>
				{#if canWrite}<div class="stream-start__actions">
					<button class="w-btn w-btn--primary w-btn--sm" type="button" on:click={focusComposer}>
						<Icon name="pencil" />
						{emptyStateActionLabel ?? $_('messages.write_first')}
					</button>
				</div>{/if}
				{/if}
			</div>
		{:else if filteredMessages.length === 0 && searchInput}
			<!-- The count is said (and announced) once, by the search toolbar or the masthead's
			     search; this block says what to try next. -->
			<div class="stream-start stream-start--empty stream-start--search">
				<h2 class="stream-start__title stream-start__title--quiet">{$_('messages.no_match', { values: { query: searchInput } })}</h2>
				<p class="stream-start__desc">{$_('stage.search_help')}</p>
			</div>
		{/if}
		<MessageList
			messages={filteredMessages}
			channelId={currentChannel}
			{messageDomScope}
			{historyKey}
			{onShowResult}
			{onReply}
			{onQuickMention}
			{firstUnreadMessageId}
			projectCards={searchInput ? NO_CARDS : projectCards}
			projectNews={searchInput ? NO_NEWS : projectNews}
			meetings={searchInput ? [] : meetings}
			on:openSettings={onOpenSettings}
		/>

		<!-- Present before it has anything to say, so the first card is announced. -->
		<span class="sr-only" role="status">{projectCards.news === 0 ? '' : projectCards.news === 1 ? $_('spb.one_new_card') : $_('spb.new_cards', { values: { n: projectCards.news } })}</span>
		<span class="sr-only" role="status">{projectNews.arrived ? $_(`project_news.arrived_${projectNews.arrived.kind}${projectNews.arrived.n === 1 ? '' : 's'}`, { values: { n: projectNews.arrived.n } }) : ''}</span>

		<!-- The typing row keeps its 24px whether or not anyone is writing, so the stream never
		     jumps when it appears; the live region exists before it has anything to say. -->
		<div class="stream-typing">
			{#if visibleTypingUsers.length > 0}
				<div class="w-typing stream-typing__row" aria-hidden="true">
					<span class="stream-typing__stamp" style={$inkFor(typingLead?.color)}>{typingInitial}</span>
					<span class="stream-typing__words">{#each typingParts as part}{#if part.name}<b>{part.text}</b>{:else}{part.text}{/if}{/each}</span>
					<span class="w-typing__dots"><i></i><i></i><i></i></span>
				</div>
			{/if}
			<span class="sr-only" aria-live="polite">{typingAnnouncement}</span>
			<AiSeenLine channelId={currentChannel} hidden={visibleTypingUsers.length > 0} />
		</div>
	</div>
{/key}
