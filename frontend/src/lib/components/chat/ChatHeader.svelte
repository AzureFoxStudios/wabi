<!--
	Row A of the stage masthead for a channel, DM or group (design contract §7.23, §8.2, §8.10).
	StageBar.svelte renders it for the channel views (Chat / Threads / Wiki / Gallery, Whiteboard)
	when no workspace has described row A through `stageHeader`.

	- Channel: `#` (or the kind glyph) in --w-sig + the name in --w-t-title; the topic as one line
	  that opens "About this channel"; display chips as words. Actions: search, pinned, More.
	  Retention ("Kept 24 hours", "Live only · not saved") is said once per screen: by the composer
	  colophon's chip where a composer shows this channel, else by a chip here (live channels,
	  galleries, a stream with no composer). About this channel keeps it as a fact.
	- DM / group: avatar 28 + name + the seal chip (PrivacyBadge, which owns every privacy word)
	  with the retention chip; actions: search, call, video, More.
	- Phone bar (52px, §8.12): avatar + name (96px floor, ellipsis) + "Chat ▾" + search + More;
	  a channel adds the People facepile before search (PeopleFacepile.svelte), whose stamps give
	  way first when the bar is short of room.
	  The avatar steps aside first when the stage has no room for it at the current text size.
	  The seal chip, Voice call and Video call have no room there, so More carries them: its
	  first row is the privacy state (glyph, word, short sentence; every word from
	  privacyState.ts) and opens the same privacy popover. The privacy state is never dropped.
	- The content-rules tag ("Reports only", "Local rules on") is also the More menu's one-line
	  context, so it stays reachable where the row has no room for it (stages under 880, phones).
	- One fixed 56px row: nothing wraps; the topic and chips give way first.
	- Search is a quiet icon that expands into a 280px kit field. The query lives in `chatSearch`
	  so the stream (Chat.svelte) filters by it; Chat.svelte publishes the result facts through
	  `chatStageInfo`. Operator syntax help sits in the results dropdown, not in the placeholder.
	  On the phone bar an open search takes row A: the lead keeps only its glyph (the avatar or
	  `#`; the name stays in the heading for assistive tech), "Chat ▾" steps aside, and the field
	  fills the row up to its Close button and More. Closing it restores the bar.
	- Channel privacy is the colophon's job (§8.10): the channel row carries no privacy chip.
	  The member privacy summary is published as `stagePrivacySummary` (with its channelId) for
	  the composer colophon's retention chip; it fails closed (null), never invents a policy and
	  is cleared when this header unmounts.
-->
<script module lang="ts">
	import { writable, type Readable } from 'svelte/store';
	import type { StageAiNotice } from './composerPrivacy';

	/** The masthead search; Chat.svelte filters the stream by `query`. */
	export type ChatSearchState = { query: string; expanded: boolean };
	export const chatSearch = writable<ChatSearchState>({ query: '', expanded: false });

	/** Set the query from anywhere (slash commands); a non-empty query opens the field. */
	export function setChatSearchQuery(query: string): void {
		chatSearch.update((state) => ({ query, expanded: state.expanded || query.trim() !== '' }));
	}

	export function resetChatSearch(): void {
		chatSearch.set({ query: '', expanded: false });
	}

	/** What the mounted chat stream tells the masthead; null while no stream is mounted. */
	export interface ChatStageInfo {
		channelId: string;
		/** The stream filters by the query (text-like channels showing messages). */
		searchable: boolean;
		resultCount: number;
		backfillBusy: boolean;
		persistMessages: boolean;
		fullHistoryRunning: boolean;
		fullHistoryPages: number;
		fullHistoryStatus: string;
		onSearchWeb: () => void;
		onToggleFullHistory: () => void;
	}
	export const chatStageInfo = writable<ChatStageInfo | null>(null);

	export type ChannelPrivacySummary = {
		channelId: string;
		retention: string;
		confidentiality: 'server_readable' | 'experimental_e2ee';
		e2ee: boolean;
		privateConversation: boolean;
		automatedContentRules: boolean;
		reportsPreserveEvidence: boolean;
	};
	const privacySummaryStore = writable<ChannelPrivacySummary | null>(null);
	/** `/api/privacy/channels/:id` for the room in the masthead (null while loading or on failure). */
	export const stagePrivacySummary: Readable<ChannelPrivacySummary | null> = { subscribe: privacySummaryStore.subscribe };

	const aiNoticeStore = writable<StageAiNotice>(null);
	/** "Human space" / "AI space" for the room in the masthead; the composer says it where the chip has no room. */
	export const stageAiNotice: Readable<StageAiNotice> = { subscribe: aiNoticeStore.subscribe };

	const KIND_WORDS: Record<string, string> = {
		text: 'Text channel',
		public: 'Text channel',
		forum: 'Forum',
		wiki: 'Wiki',
		gallery: 'Gallery',
		lore: 'Project channel',
		planning: 'Project channel',
		announcement: 'Announcements',
		reception: 'Reception'
	};
</script>

<script lang="ts">
	import SuggestionList from '$lib/suggestions/SuggestionList.svelte';
	import { searchCompletions } from '$lib/suggestions/providers';
	import { tick, untrack, type Snippet } from 'svelte';
	import { get } from 'svelte/store';
	import { _ } from '$lib/i18n';
	import { tablesAsText } from '$lib/messageTables';
	import { displayEnhancementSettingsStore } from '$lib/displayEnhancements';
	import { activeServerSettings, activeServerSpoilAll, activeServerUnspoilAll, toggleServerMutedChannelId } from '$lib/serverSettings';
	import {
		privacyWords,
		resolvePrivacySubject,
		retentionChipVisible,
		retentionFact,
		retentionLabel,
		retentionTitle
	} from '$lib/privacy/privacyState';
	import { composerColophons } from './composerPrivacy';
	import { anyAiHere, roomAiListOf, refreshRoomAis } from '$lib/roomAiPlace';
	import RoomAiList from './RoomAiList.svelte';
	import { isMobile } from '$lib/layoutStoreStates';
	import { getLoreBinding, parseLoreChannelId, type LoreChannelBinding } from '$lib/api/lore';
	import { getAuthToken } from '$lib/authSession';
	import { activeServerUrl } from '$lib/serverUrl';
	import { hasAddonCapability } from '$lib/addonInventory';
	import {
		channelMessagesStore,
		channels,
		currentUser,
		getDMOtherUser,
		getSocket,
		pinChannel,
		socket,
		togglePinMessage,
		unpinChannel,
		userLookup,
		type Message
	} from '$lib/socket';
	import { NO_ROOM_YET, askAsMember } from '$lib/channelStore';
	import { roomRetention } from '$lib/retentionDisplay';
	import { canPinIn } from '$lib/messagePinAccess';
	import { showToast } from '$lib/toast';
	import { communityRulesAvailable, communityRulesOpen } from '$lib/communityRulesUi';
	import { callMode, isInCall, outgoingCall } from '$lib/callingStateStores';
	import { startCall } from '$lib/calling';
	import { isGuestAccount } from '$lib/guestAccount';
	import { getUserIdentityKey } from '$lib/localNicknames';
	import { cachedE2eeStatus, refreshE2eeStatus } from '$lib/dm/dmE2eeState';
	import { watchComposerRoomStatus, type RoomStatusSocket } from './composerRoomStatus';
	import type { E2eeRoomStatus } from '$lib/e2ee';
	import { mediaUrl } from '$lib/mediaUrl';
	import { inkFor } from '$lib/theme/identity';
	import PeopleFacepile from './PeopleFacepile.svelte';
	import { portal } from '$lib/actions/portal';
	import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
	import { channelGlyph } from '$lib/channelGlyph';
	import { channelPins, pinnedIn } from '$lib/channelPins';
	import { showMessage } from '$lib/messagePagination';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Menu from '$lib/components/ui/Menu.svelte';
	import { thingMenu } from '$lib/context-menu/openThing';
	import { roomLink } from '$lib/context-menu/thingLinks';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';
	import PrivacyBadge from '$lib/components/PrivacyBadge.svelte';
	import PrivacyPopover from '$lib/components/PrivacyPopover.svelte';
	import GroupAvatar from '$lib/components/GroupAvatar.svelte';
	import type { WorkspaceViewKey } from './types';
	import { canCarryMark, loadRoomAiSpace, roomAiNotice, type RoomAiSpace } from '$lib/aiSpaceChoice';
	import { watchAiSpaces } from '$lib/aiSpaceEvents';

	let {
		channelId = '',
		view = 'messages',
		trail
	}: {
		channelId?: string;
		view?: WorkspaceViewKey;
		/** Rendered right after the name, outside the clipped lead so its 44px touch band survives
		 *  (the phone's "Chat ▾" workspace button). */
		trail?: Snippet;
	} = $props();

	const uid = $props.id();
	const channel = $derived($channels.find((entry) => entry.id === channelId));
	const kind = $derived(channel?.type || 'text');
	const isDM = $derived(kind === 'dm');
	const isGroup = $derived(kind === 'group');
	const conversation = $derived(isDM || isGroup);
	const peer = $derived(isDM ? getDMOtherUser(channel, $currentUser, $userLookup) : null);
	// Prefer the live peer identity for DMs: the stored channel name can be stale or blank.
	const name = $derived(isDM && peer?.username ? peer.username : channel?.name || channelId);
	const topic = $derived(conversation ? '' : channel?.description?.trim() || '');
	const glyph = $derived(channelGlyph(kind));

	// ---------------------------------------------------------------- privacy summary (fail closed)
	let askedSummary = $state<ChannelPrivacySummary | null>(null);
	/** How long messages are kept is in the room's row, which hears of a change at once. An older server says it only here. */
	const privacySummary = $derived(askedSummary && { ...askedSummary, retention: roomRetention(channel) ?? askedSummary.retention });
	let privacyRequestKey = '';
	let privacyRequest = 0;
	$effect(() => {
		const value = privacySummary;
		privacySummaryStore.set(value);
		// Unmounted (Planner, Files, the DM hub): no room is in the masthead, so publish none.
		return () => {
			if (get(privacySummaryStore) === value) privacySummaryStore.set(null);
		};
	});

	async function refreshPrivacySummary(id: string, requestKey: string): Promise<void> {
		const ticket = ++privacyRequest;
		const current = () => ticket === privacyRequest && `${get(activeServerUrl)}|${channelId}` === requestKey;
		askedSummary = null;
		const server = get(activeServerUrl);
		if (!getAuthToken(server)) return;
		try {
			const response = await askAsMember(id, async () => {
				if (!current()) return null;
				const answer = await fetch(`${server}/api/privacy/channels/${encodeURIComponent(id)}`, {
					headers: { Authorization: `Bearer ${getAuthToken(server)}` },
					credentials: 'include'
				});
				return answer.status === 403 ? null : answer;
			});
			if (!response?.ok) return;
			const value = await response.json();
			if (current()) askedSummary = value;
		} catch {
			// Privacy labels fail closed by disappearing; never invent a policy.
		}
	}

	function requestPrivacySummary(force = false): void {
		// Before the list of rooms arrives there is only the stand-in, which the server does not know.
		if (!channelId || (channelId === NO_ROOM_YET && !channel)) {
			privacyRequestKey = '';
			askedSummary = null;
			return;
		}
		const key = `${$activeServerUrl}|${channelId}`;
		if (!force && key === privacyRequestKey) return;
		privacyRequestKey = key;
		void refreshPrivacySummary(channelId, key);
	}

	$effect(() => {
		void channelId;
		void $activeServerUrl;
		requestPrivacySummary();
	});

	// ---------------------------------------------------------------- DM / group encryption status
	// Display only: the send path asks the server on every send. The seal chip uses the same watcher
	// as the composer colophon, so the two never disagree for longer than one poll: it re-asks while
	// the room is not settled (5 s), on room and policy events, on window focus and after a failed
	// request (2 s, 4 s, 8 s). A failure keeps what it had ("Checking privacy…"), never a claim.
	let e2eeStatus = $state<E2eeRoomStatus | null>(null);
	$effect(() => {
		const id = channelId;
		if (!conversation || !id) {
			e2eeStatus = null;
			return;
		}
		e2eeStatus = null;
		const watch = untrack(() =>
			watchComposerRoomStatus<E2eeRoomStatus>({
				channelId: id,
				refresh: refreshE2eeStatus,
				cached: cachedE2eeStatus,
				socket: () => getSocket() as unknown as RoomStatusSocket | null,
				onStatus: (status) => {
					e2eeStatus = status;
				},
				focusTarget: typeof window !== 'undefined' ? window : null
			})
		);
		return () => watch.dispose();
	});

	$effect(() => {
		// After a lost connection this is another one.
		const live = $socket;
		const onPolicyUpdated = () => {
			// Policy changes are not silent: refresh the visible contract now and say so.
			requestPrivacySummary(true);
			showToast($_('chat_header.policy_changed'), 'info');
		};
		live?.on('privacy-policy-updated', onPolicyUpdated);
		return () => live?.off('privacy-policy-updated', onPolicyUpdated);
	});

	// ---------------------------------------------------------------- display chips (words, no emoji)
	let loreBinding = $state<LoreChannelBinding | null>(null);
	$effect(() => {
		const id = channelId;
		loreBinding = null;
		let live = true;
		void (async () => {
			const numeric = parseLoreChannelId(id);
			const token = getAuthToken();
			if (!numeric || !token) return;
			if (!(await hasAddonCapability('lore'))) return;
			try {
				const binding = await getLoreBinding(token, numeric);
				if (live) loreBinding = binding;
			} catch {
				if (live) loreBinding = null;
			}
		})();
		return () => {
			live = false;
		};
	});

	type Chip = { id: string; label: string; title: string };
	const chips = $derived.by<Chip[]>(() => {
		const list: Chip[] = [];
		if (channel?.forceSpoiler) list.push({ id: 'spoilers', label: $_('chat_header.spoilers'), title: $_('chat_header.spoilers_title') });
		if (loreBinding) list.push({ id: 'lore', label: $_('chat_header.lore_label', { values: { path: loreBinding.path } }), title: $_('chat_header.lore_title', { values: { path: loreBinding.path, branch: loreBinding.branch, mode: loreBinding.mode } }) });
		if ($displayEnhancementSettingsStore.spoilerAllMessagesEnabled) list.push({ id: 'spoil-all', label: $_('chat_header.spoil_all'), title: $_('chat_header.spoil_all_title') });
		if ($activeServerSpoilAll) list.push({ id: 'server-spoiled', label: $_('chat_header.server_spoiled'), title: $_('chat_header.server_spoiled_title') });
		if ($activeServerUnspoilAll) list.push({ id: 'server-unspoiled', label: $_('chat_header.server_unspoiled'), title: $_('chat_header.server_unspoiled_title') });
		return list;
	});
	// Retention is a truth chip of its own (never folded into "+N", never a privacy claim, no
	// lock), said once per screen: the composer colophon carries it wherever a composer shows
	// this channel; this chip says it only where none does (live channels, galleries).
	const RETENTION_ELSEWHERE = new Set(['lore', 'planning', 'wiki', 'forum']);
	const colophonCarriesRetention = $derived(($composerColophons[channelId] ?? 0) > 0);
	const retention = $derived(
		!conversation && view === 'messages' && !RETENTION_ELSEWHERE.has(kind) && !colophonCarriesRetention && retentionChipVisible(privacySummary)
			? { label: retentionLabel(privacySummary, $_), title: retentionTitle(privacySummary, $_) }
			: null
	);
	// At most two chips in the row (one beside retention); the rest are named in one "+N" tag so
	// the row never wraps.
	const chipRoom = $derived(retention ? 1 : 2);
	const shownChips = $derived(chips.slice(0, chipRoom));
	const extraChips = $derived(chips.slice(chipRoom));
	const rulesTag = $derived(
		conversation && privacySummary?.privateConversation
			? privacySummary.automatedContentRules
				? { label: $_('chat_header.local_rules'), title: $_('chat_header.local_rules_title') }
				: { label: $_('chat_header.reports_only'), title: $_('chat_header.reports_only_title') }
			: null
	);

	// ---------------------------------------------------------------- DM calls
	// The server lets a guest ring nobody.
	const mayRing = $derived(!isGuestAccount($currentUser));
	const callActive = $derived(($isInCall && $callMode === 'direct') || Boolean($outgoingCall));
	const callPending = $derived(Boolean($outgoingCall) && !$isInCall && $callMode === 'direct');

	const callWord = $derived(callActive ? (callPending ? $_('chat_header.calling') : $_('chat_header.call_active')) : undefined);

	async function startDmCall(video: boolean): Promise<void> {
		const live = get(socket);
		if (!live || !peer || callActive) return;
		try {
			await startCall(live, getUserIdentityKey(peer), video, { scope: 'dm', displayName: peer.username });
		} catch (error) {
			console.warn(`[Call] DM ${video ? 'video' : 'voice'} call failed to start:`, error);
		}
	}

	// ---------------------------------------------------------------- the phone conversation bar
	// One input for the header chip and the phone's More row, so both always say the same state.
	const phone = $derived($isMobile);
	const privacyInput = $derived({ channelType: isGroup ? 'group' : 'dm', policy: e2eeStatus });
	const privacy = $derived(conversation ? resolvePrivacySubject({ input: privacyInput }).state : null);
	let privacyOpen = $state(false);
	let privacyAnchor = $state<HTMLElement | null>(null);
	const privacyPopId = `stage-privacy-${uid}`;
	$effect(() => {
		// The popover belongs to the phone bar's More row; the desktop chip owns its own.
		if (!phone || !conversation) privacyOpen = false;
	});

	function openPrivacy(): void {
		privacyAnchor = moreTrigger();
		privacyOpen = true;
	}

	// ---------------------------------------------------------------- search
	const info = $derived($chatStageInfo && $chatStageInfo.channelId === channelId ? $chatStageInfo : null);
	const searchable = $derived(Boolean(info?.searchable) && view === 'messages');
	const searchLabel = $derived(
		conversation
			? $_('stage.search_conversation', { values: { name } })
			: $_('stage.search_channel', { values: { channel: name } })
	);
	const query = $derived($chatSearch.query);
	const expanded = $derived(searchable && $chatSearch.expanded);
	const betterSearch = $derived(Boolean($displayEnhancementSettingsStore.betterSearchPageEnabled));
	const dropId = `stage-search-drop-${uid}`;
	let searchBox = $state<HTMLElement | null>(null);
	let searchField = $state<HTMLInputElement | null>(null);
	let searchButton = $state<HTMLButtonElement | null>(null);
	let searchFocused = $state(false);
	let searchList = $state<SuggestionList>();
	let searchRequest = $state.raw<{ room: typeof channelId; query: string; end: number }>();
	const suggestions = $derived.by(() => {
		if (!expanded || !searchFocused || searchRequest?.room !== channelId || searchRequest?.query !== query) return null;
		return searchCompletions(query.slice(0, searchRequest.end), () => channelMessages.map(message => message.user));
	});
	function refreshSearch() {
		const field = searchField;
		searchList?.reset();
		searchRequest = field && field.selectionStart !== null && field.selectionStart === field.selectionEnd
			? { room: channelId, query: field.value, end: field.selectionStart }
			: undefined;
	}
	function pickSearch(index: number) {
		const field = searchField;
		const row = suggestions?.items[index];
		if (!field || !row || !suggestions || !searchRequest || field.value !== searchRequest.query ||
			field.selectionStart !== searchRequest.end || field.selectionEnd !== searchRequest.end) return;
		field.setRangeText(row.insert, suggestions.start, searchRequest.end, 'end');
		setChatSearchQuery(field.value);
		if (row.again) refreshSearch();
		else searchRequest = undefined;
	}
	// With the better search page on, the drop only carries the operator help line; the count and
	// the Search on Web / full-history actions live in the stream's results toolbar right under the
	// bar. So the help shows only while the field is focused and empty, and never covers that
	// toolbar once a query is typed (on phones the drop spans the bar).
	const dropVisible = $derived(
		expanded && !suggestions?.items.length && (betterSearch ? searchFocused && query.trim() === '' : searchFocused || query.trim() !== '')
	);

	async function openSearch(): Promise<void> {
		chatSearch.update((state) => ({ ...state, expanded: true }));
		await tick();
		searchField?.focus();
	}

	async function closeSearch(restoreFocus: boolean): Promise<void> {
		chatSearch.set({ query: '', expanded: false });
		if (!restoreFocus) return;
		await tick();
		searchButton?.focus();
	}

	function onSearchKeydown(event: KeyboardEvent): void {
		if (event.isComposing || event.keyCode === 229) return;
		if (searchList?.handleKey(event)) return;
		if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) searchRequest = undefined;
		if (event.key !== 'Escape') return;
		event.preventDefault();
		event.stopPropagation();
		if (query.trim()) setChatSearchQuery('');
		else void closeSearch(true);
	}

	$effect(() => {
		if (!expanded) return;
		// A press outside an idle field folds it back into its icon.
		const onPress = (event: PointerEvent) => {
			if (searchBox?.contains(event.target as Node)) return;
			if (!get(chatSearch).query.trim()) chatSearch.update((state) => ({ ...state, expanded: false }));
		};
		document.addEventListener('pointerdown', onPress);
		return () => document.removeEventListener('pointerdown', onPress);
	});

	// ---------------------------------------------------------------- pinned messages
	let channelMessages = $state<Message[]>([]);
	$effect(() => {
		const id = channelId;
		if (!id) {
			channelMessages = [];
			return;
		}
		return channelMessagesStore(id).subscribe((list) => {
			channelMessages = list || [];
		});
	});
	const pinned = $derived(pinnedIn(channelMessages, $channelPins[channelId ?? '']));
	const pinnedLabel = $derived($_('stage.pinned'));

	function excerpt(text: string | undefined): string {
		const flat = tablesAsText(text || '').replace(/\s+/g, ' ').trim();
		return flat.length > 140 ? `${flat.slice(0, 140)}…` : flat;
	}

	function timeOf(timestamp: number | undefined): string {
		if (!timestamp) return '';
		return new Date(timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
	}

	function jumpTo(messageId: string): void {
		const target = document.getElementById(`message-${messageId}`);
		closePop(false);
		const still = document.documentElement.dataset.motion === 'reduce' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
		// Further back than the rows on screen: load it.
		if (!target && channelId) { showMessage(channelId, messageId); return; }
		target?.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'center' });
	}

	// ---------------------------------------------------------------- human space or AI space
	// What the server says about this room; nothing is shown until it has said so.
	let roomAi = $state<RoomAiSpace | null>(null);
	let roomAiFailed = $state(false);
	let roomAiRequest = 0;
	const roomAiShown = $derived(Boolean(channel) && canCarryMark(kind));
	const aiNotice = $derived(roomAi ? roomAiNotice($_, roomAi, $anyAiHere) : null);
	$effect(() => {
		const notice = aiNotice && channelId ? { channelId, words: aiNotice.short, onScreen: !phone } : null;
		aiNoticeStore.set(notice);
		return () => aiNoticeStore.update((shown) => (shown === notice ? null : shown));
	});
	const aiPopBody = $derived(roomAiFailed ? $_('ai_space.load_failed') : (aiNotice?.body ?? ''));

	async function loadRoomAi(id: string, server: string): Promise<void> {
		const ticket = ++roomAiRequest;
		if (!getAuthToken(server)) return;
		const failed = () => {
			if (ticket !== roomAiRequest) return;
			roomAi = null;
			roomAiFailed = true;
		};
		try {
			const answer = await askAsMember(id, async () => ticket !== roomAiRequest ? null
				: loadRoomAiSpace({ server, token: getAuthToken(server) ?? '' }, id).catch((why) => { if (why?.status === 403) return null; throw why; }), failed);
			if (!answer) return failed();
			if (ticket !== roomAiRequest) return;
			roomAi = answer;
			roomAiFailed = false;
			// Whose they are. A room without AI accounts needs no second question.
			if ((answer.state === 'ready' || answer.state === 'unreadable') && (answer.bots.length || $roomAiListOf(id))) void refreshRoomAis(id);
		} catch {
			failed();
		}
	}

	$effect(() => {
		const id = channelId;
		const server = $activeServerUrl;
		void $currentUser?.dbUserId;
		const wanted = roomAiShown;
		untrack(() => {
			roomAiRequest += 1;
			roomAi = null;
			roomAiFailed = false;
		});
		if (!id || !server || !wanted) return;
		return watchAiSpaces((changed) => {
			if (changed === null || changed === id) void loadRoomAi(id, server);
		});
	});

	// ---------------------------------------------------------------- popovers (About, Pinned, AI accounts)
	type PopKind = 'about' | 'pinned' | 'ai';
	let aiButton = $state<HTMLButtonElement | null>(null);
	let pop = $state<PopKind | null>(null);
	let popAnchor = $state<HTMLElement | null>(null);
	let popElement = $state<HTMLDivElement | null>(null);
	let popPosition = $state({ left: 0, top: 0 });
	let topicButton = $state<HTMLButtonElement | null>(null);
	let pinnedButton = $state<HTMLButtonElement | null>(null);
	let moreButton = $state<HTMLElement | null>(null);
	const popId = `stage-pop-${uid}`;

	async function openPop(kind: PopKind, anchor: HTMLElement | null): Promise<void> {
		if (pop === kind) {
			closePop(true);
			return;
		}
		// Which bots are in the room can have changed since the room was opened.
		if (kind === 'ai') void loadRoomAi(channelId, $activeServerUrl);
		pop = kind;
		popAnchor = anchor;
		await tick();
		place();
		popElement?.focus({ preventScroll: true });
	}

	function closePop(restoreFocus: boolean): void {
		if (!pop) return;
		const anchor = popAnchor;
		pop = null;
		popAnchor = null;
		if (restoreFocus) anchor?.focus({ preventScroll: true });
	}

	function place(): void {
		if (!popElement || !popAnchor) return;
		const box = popAnchor.getBoundingClientRect();
		const width = popElement.offsetWidth;
		const alignEnd = pop === 'pinned';
		const left = alignEnd ? box.right - width : box.left;
		popPosition = {
			left: Math.max(8, Math.min(left, window.innerWidth - width - 8)),
			top: box.bottom + 6
		};
	}

	$effect(() => {
		if (!pop) return;
		const onPress = (event: PointerEvent) => {
			const target = event.target as Node;
			if (popElement?.contains(target) || popAnchor?.contains(target)) return;
			closePop(false);
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== 'Escape') return;
			event.preventDefault();
			event.stopPropagation();
			closePop(true);
		};
		const onResize = () => place();
		document.addEventListener('pointerdown', onPress, true);
		document.addEventListener('keydown', onKey, true);
		window.addEventListener('resize', onResize);
		return () => {
			document.removeEventListener('pointerdown', onPress, true);
			document.removeEventListener('keydown', onKey, true);
			window.removeEventListener('resize', onResize);
		};
	});

	// A channel switch closes what was open about the previous one.
	$effect(() => {
		void channelId;
		untrack(() => {
			closePop(false);
			privacyOpen = false;
		});
	});

	function onPopFocusOut(event: FocusEvent): void {
		const next = event.relatedTarget as Node | null;
		if (!next || popElement?.contains(next) || popAnchor?.contains(next)) return;
		closePop(false);
	}

	// ---------------------------------------------------------------- More menu
	/** A popover opened from More anchors to its own control when that is on screen (a narrow
	 *  stage hides the topic; the phone bar hides Pinned), else to the More button. */
	function shown(element: HTMLElement | null): HTMLElement | null {
		return element && element.getClientRects().length > 0 ? element : null;
	}
	function moreTrigger(): HTMLElement | null {
		return moreButton?.querySelector<HTMLElement>('button') ?? null;
	}
	const isBookmarked = $derived(Boolean($currentUser?.id && channel?.pinnedBy?.includes($currentUser.id)));
	// The store value, not the helper: the mute label must follow the sidebar's MUTED word.
	const muted = $derived($activeServerSettings.mutedChannelIds?.includes(channelId) === true);
	const moreItems = $derived.by<MenuEntry[]>(() => {
		if (!channelId) return [];
		const items: MenuEntry[] = [];
		if (conversation && phone && privacy) {
			// The phone bar has no room for the seal chip: the state is the first row (§9.2 words).
			const words = privacyWords(privacy, { conversation: true, t: $_ });
			const short = privacyWords(privacy, { surface: 'phone', conversation: true, t: $_ });
			items.push({ id: 'privacy', label: words.word, icon: words.glyph, seal: true, keepCase: true, hint: short.sentence || undefined, onSelect: () => void tick().then(openPrivacy) });
			if (isDM && peer && mayRing) {
				const user = peer.username;
				items.push({ id: 'voice-call', label: $_('chat.dm.voice_call_title', { values: { user } }), icon: 'phone', keepCase: true, disabled: callActive, hint: callWord, onSelect: () => void startDmCall(false) });
				items.push({ id: 'video-call', label: $_('chat.dm.video_call_title', { values: { user } }), icon: 'video', keepCase: true, disabled: callActive, hint: callWord, onSelect: () => void startDmCall(true) });
			}
			items.push({ id: 'phone-sep', type: 'separator' });
		}
		if (!conversation) {
			items.push(...thingMenu({ kind: 'room', title: channel?.name ?? '', actions: () => ({ href: roomLink(channelId) }) }), { id: 'room-sep', type: 'separator' });
			items.push({ id: 'about', label: $_('stage.about_channel'), icon: 'info', onSelect: () => void tick().then(() => openPop('about', shown(topicButton) ?? moreTrigger())) });
			if (searchable) items.push({ id: 'pinned', label: pinnedLabel, icon: 'pin', hint: pinned.length ? String(pinned.length) : undefined, onSelect: () => void tick().then(() => openPop('pinned', shown(pinnedButton) ?? moreTrigger())) });
			if (aiNotice || roomAiFailed) items.push({ id: 'ai_space', label: aiNotice?.short ?? $_('ai_space.col'), icon: 'users', onSelect: () => void tick().then(() => openPop('ai', shown(aiButton) ?? moreTrigger())) });
			items.push({ id: 'bookmark', label: isBookmarked ? $_('chat_header.remove_bookmark') : $_('chat_header.bookmark'), icon: 'star', onSelect: () => void (isBookmarked ? unpinChannel(channelId) : pinChannel(channelId)) });
		}
		items.push({
			id: 'mute',
			label: muted ? (conversation ? $_('chat_header.unmute_conv') : $_('chat_header.unmute_channel')) : conversation ? $_('chat_header.mute_conv') : $_('chat_header.mute_channel'),
			icon: 'eyeOff',
			hint: $_('chat_header.this_device'),
			onSelect: () => toggleServerMutedChannelId(channelId)
		});
		if ($communityRulesAvailable) {
			items.push({ id: 'rules-sep', type: 'separator' });
			items.push({ id: 'rules', label: $_('chat_header.community_rules'), icon: 'book', onSelect: () => communityRulesOpen.set(true) });
		}
		return items;
	});
	const kindWord = $derived(KIND_WORDS[kind] ?? $_('chat_header.channel_word'));
	// About states how long messages are kept too, so the phone bar (no chip room) can reach it.
	const keptFact = $derived(!conversation && !RETENTION_ELSEWHERE.has(kind) ? retentionFact(privacySummary, $_) : null);
</script>

{#snippet searchControl()}
	{#if searchable}
		<div class="stage-search" class:open={expanded} bind:this={searchBox} role="search" aria-label={searchLabel}>
			{#if expanded}
				<label class="w-field w-field--chrome stage-search__field">
					<Icon name="search" size={16} />
					<input
						bind:this={searchField}
						type="text"
						enterkeyhint="search"
						autocomplete="off"
						spellcheck="false"
						value={query}
						placeholder={searchLabel}
						aria-label={searchLabel}
						aria-describedby={dropVisible ? dropId : undefined}
						oninput={(event) => {
							setChatSearchQuery(event.currentTarget.value);
							if (!(event instanceof InputEvent && event.isComposing)) refreshSearch();
						}}
						oncompositionstart={() => (searchRequest = undefined)}
						oncompositionend={refreshSearch}
						onclick={refreshSearch}
						onkeydown={onSearchKeydown}
						onfocus={() => (searchFocused = true)}
						onblur={() => { searchFocused = false; searchRequest = undefined; }}
					/>
				</label>
				{#if phone}
					<!-- The phone has no Esc key, and a press outside keeps a typed query: this is the way back. -->
					<button type="button" class="w-ibtn stage-search__close" aria-label={$_('common.close')} onclick={() => void closeSearch(true)}>
						<Icon name="x" />
					</button>
				{/if}
				{#if searchField && suggestions?.items.length}
					<SuggestionList bind:this={searchList} field={searchField} items={suggestions.items} kind="search"
						label={searchLabel} onpick={pickSearch} onclose={() => (searchRequest = undefined)} />
				{:else if dropVisible}
					<div class="stage-search__drop" id={dropId}>
						{#if query.trim() && info && !betterSearch}
							<p class="stage-search__count" role="status" aria-live="polite">
								{info.resultCount === 1
									? $_('chat.search.results_one', { values: { count: info.resultCount } })
									: $_('chat.search.results_many', { values: { count: info.resultCount } })}
								{#if info.backfillBusy}<span class="stage-search__busy"> · {$_('chat.search.loading_older')}</span>{/if}
							</p>
							{#if info.persistMessages || $displayEnhancementSettingsStore.googleSearchReplaceEnabled}
								<div class="stage-search__actions">
									{#if info.persistMessages}
										<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={info.onToggleFullHistory}>
											{info.fullHistoryRunning
												? $_('chat.search.stop', { values: { count: info.fullHistoryPages } })
												: $_('chat.search.full_history')}
										</button>
									{/if}
									{#if $displayEnhancementSettingsStore.googleSearchReplaceEnabled}
										<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={info.onSearchWeb}>{$_('chat_header.search_web')}</button>
									{/if}
								</div>
							{/if}
							{#if info.fullHistoryStatus}<p class="stage-search__status">{info.fullHistoryStatus}</p>{/if}
						{/if}
						<p class="stage-search__help">{$_('stage.search_help')}</p>
					</div>
				{/if}
			{:else}
				<Tooltip text={searchLabel} placement="bottom">
					<button bind:this={searchButton} type="button" class="w-ibtn" aria-label={searchLabel} aria-expanded="false" onclick={openSearch}>
						<Icon name="search" />
					</button>
				</Tooltip>
			{/if}
		</div>
	{/if}
{/snippet}

{#snippet moreMenu()}
	{#if moreItems.length}
		<span class="stage-a__menu" bind:this={moreButton}>
			<Menu
				label={$_('stage.more_actions')}
				triggerLabel={$_('stage.more_actions')}
				class="w-ibtn"
				align="end"
				heading={conversation ? name : `#${name}`}
				subheading={rulesTag ? `${rulesTag.label} · ${rulesTag.title}` : null}
				items={moreItems}
			>
				<Icon name="more" />
			</Menu>
		</span>
	{/if}
{/snippet}

{#if conversation}
	<div class="stage-a__lead stage-a__lead--dm" class:stage-a__lead--searching={expanded}>
		{#if isGroup && channel}
			<span class="stage-a__avatar stage-a__avatar--group" aria-hidden="true"><GroupAvatar {channel} size={28} /></span>
		{:else if peer?.profilePicture}
			<img class="stage-a__avatar" src={mediaUrl(peer.profilePicture)} alt="" />
		{:else}
			<span class="stage-a__avatar stage-a__avatar--stamp" style={$inkFor(peer?.roleColor || peer?.color)} aria-hidden="true">{(name || '?').charAt(0).toUpperCase()}</span>
		{/if}
		<h2 class="stage-a__title"><span class="stage-a__name">{name}</span></h2>
		{#if !phone}
			<PrivacyBadge
				variant="popover-trigger"
				input={privacyInput}
				retention={privacySummary}
				showRetention
				room={name}
				placement="bottom"
			/>
			{#if rulesTag}<span class="w-tag stage-a__chip stage-a__rules" title={rulesTag.title}>{rulesTag.label}</span>{/if}
		{/if}
	</div>
	{@render trail?.()}
	<div class="stage-a__actions" class:stage-a__actions--searching={expanded}>
		{#if isDM && peer && callActive}
			<span class="w-tag stage-a__call" role="status" aria-live="polite"><span class="w-dot w-dot--online"></span>{callWord}</span>
		{/if}
		{@render searchControl()}
		{#if isDM && peer && mayRing && !phone}
			<Tooltip text={$_('chat.dm.voice_call_title', { values: { user: peer.username } })} placement="bottom">
				<button type="button" class="w-ibtn" aria-label={$_('chat.dm.voice_call_title', { values: { user: peer.username } })} disabled={callActive} onclick={() => void startDmCall(false)}>
					<Icon name="phone" />
				</button>
			</Tooltip>
			<Tooltip text={$_('chat.dm.video_call_title', { values: { user: peer.username } })} placement="bottom">
				<button type="button" class="w-ibtn" aria-label={$_('chat.dm.video_call_title', { values: { user: peer.username } })} disabled={callActive} onclick={() => void startDmCall(true)}>
					<Icon name="video" />
				</button>
			</Tooltip>
		{/if}
		{@render moreMenu()}
	</div>
{:else}
	<div class="stage-a__lead" class:stage-a__lead--searching={expanded}>
		<h2 class="stage-a__title">
			{#if glyph}<Icon name={glyph} size={18} class="stage-a__glyph-icon" />{:else}<span class="stage-a__glyph" aria-hidden="true">#</span>{/if}<span class="stage-a__name">{name}</span>
		</h2>
		{#if topic}
			<button
				bind:this={topicButton}
				type="button"
				class="stage-a__topic"
				aria-haspopup="dialog"
				aria-expanded={pop === 'about'}
				aria-controls={pop === 'about' ? popId : undefined}
				title={topic}
				onclick={() => void openPop('about', topicButton)}
			>{topic}</button>
		{/if}
		{#if aiNotice && !phone}
			<button
				bind:this={aiButton}
				type="button"
				class="w-tag stage-a__chip stage-a__ai"
				aria-haspopup="dialog"
				aria-expanded={pop === 'ai'}
				aria-controls={pop === 'ai' ? popId : undefined}
				onclick={() => void openPop('ai', aiButton)}
			>{aiNotice.short}</button>
		{/if}
		{#if retention || shownChips.length}
			<span class="stage-a__chips">
				{#if retention}<span class="w-tag stage-a__chip stage-a__kept" title={retention.title}><Icon name="clock" size={12} />{retention.label}</span>{/if}
				{#each shownChips as chip (chip.id)}<span class="w-tag stage-a__chip" title={chip.title}>{chip.label}</span>{/each}
				{#if extraChips.length}<span class="w-tag stage-a__chip" title={extraChips.map((chip) => chip.label).join(' · ')}>+{extraChips.length}</span>{/if}
			</span>
		{/if}
	</div>
	{@render trail?.()}
	{#if phone && !expanded}<PeopleFacepile />{/if}
	<div class="stage-a__actions" class:stage-a__actions--searching={expanded}>
		{@render searchControl()}
		{#if searchable}
			<Tooltip text={pinned.length ? `${pinnedLabel} · ${pinned.length}` : pinnedLabel} placement="bottom">
				<button
					bind:this={pinnedButton}
					type="button"
					class="w-ibtn stage-a__pinned"
					aria-label={pinned.length ? `${pinnedLabel}, ${pinned.length}` : pinnedLabel}
					aria-haspopup="dialog"
					aria-expanded={pop === 'pinned'}
					aria-controls={pop === 'pinned' ? popId : undefined}
					onclick={() => void openPop('pinned', pinnedButton)}
				>
					<Icon name="pin" />
				</button>
			</Tooltip>
		{/if}
		{@render moreMenu()}
	</div>
{/if}

{#if conversation && phone && privacy}
	<PrivacyPopover
		bind:open={privacyOpen}
		anchor={privacyAnchor}
		id={privacyPopId}
		state={privacy}
		conversation
		room={name}
		retention={privacySummary}
		placement="bottom"
	/>
{/if}

{#if pop}
	<div
		use:portal
		bind:this={popElement}
		id={popId}
		class="w-pop stage-pop"
		class:stage-pop--list={pop === 'pinned'}
		role="dialog"
		aria-labelledby={`${popId}-title`}
		tabindex="-1"
		style:left={`${popPosition.left}px`}
		style:top={`${popPosition.top}px`}
		onfocusout={onPopFocusOut}
	>
		{#if pop === 'about'}
			<p class="w-pop__title" id={`${popId}-title`}>
				{#if glyph}<Icon name={glyph} size={16} />{:else}<span class="stage-pop__hash" aria-hidden="true">#</span>{/if}{name}
			</p>
			<p class="w-pop__body stage-pop__topic">{topic || $_('chat_header.no_topic')}</p>
			<dl class="w-pop__facts">
				<dt>{$_('chat_header.kind')}</dt>
				<dd>{kindWord}</dd>
				{#if keptFact}
					<dt>{$_('chat_header.messages_kept')}</dt>
					<dd>{keptFact}</dd>
				{/if}
			</dl>
		{:else if pop === 'ai'}
			<p class="w-pop__title" id={`${popId}-title`}>{aiNotice?.short ?? $_('ai_space.col')}</p>
			<p class="w-pop__body">{aiPopBody}</p>
			{#if aiNotice?.bots.length}
				<RoomAiList bots={aiNotice.bots} shutOut={aiNotice.shutOut} list={$roomAiListOf(channelId)} />
			{/if}
		{:else}
			<p class="w-pop__title" id={`${popId}-title`}><Icon name="pin" size={16} />{pinnedLabel}{#if pinned.length}<span class="w-count">{pinned.length}</span>{/if}</p>
			{#if pinned.length}
				<ul class="stage-pop__pins">
					{#each pinned as message (message.id)}
						<li class="stage-pop__pin">
							<button type="button" class="stage-pop__jump" onclick={() => jumpTo(message.id)}>
								<span class="stage-pop__meta"><span class="stage-pop__who">{message.user}</span><span class="w-count">{timeOf(message.timestamp)}</span></span>
								<span class="stage-pop__text">{excerpt(message.text)}</span>
							</button>
							{#if $canPinIn(channelId, message)}
								<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('chat_header.unpin_aria', { values: { user: message.user } })} onclick={() => void togglePinMessage(channelId, message.id)}>
									<Icon name="x" />
								</button>
							{/if}
						</li>
					{/each}
				</ul>
			{:else}
				<p class="w-pop__body">{$_('chat_header.nothing_pinned', { values: { name } })}</p>
			{/if}
		{/if}
	</div>
{/if}
