<script lang="ts">
	import { directoryNavigation } from '$lib/suggestions/directory';
	import { _ } from '$lib/i18n';
	import { openGames } from '$lib/games/navigation';
	import { createEventDispatcher } from 'svelte';
	import { channels, channelMessages, channelUnreadCounts, currentUser, users, serverMembers, connected, createDM, deleteDM, leaveGroup, socket, joinChannel } from '$lib/socket';
	import { callRefusalKey, dmRefusalKey, isGuestAccount } from '$lib/guestAccount';
	import { listedMembers } from '$lib/guestMemberVisibility';
	import { layoutStore } from '$lib/layoutStore';
	import { brandName } from '$lib/branding';
	import { showToast } from '$lib/toast';
	import { confirmAction } from '$lib/confirm';
	import { NOTES_DM_ID } from '$lib/layoutStore';
	import { activeCallSessionId, incomingCall, outgoingCall, startCall, startGroupCall, type GroupCallRingingTarget } from '$lib/calling';
	import { longpress } from '$lib/actions/longpress';
	import ContextMenu, { type MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
	import type { ContextMenuIcon } from '$lib/context-menu/types';
	import Icon from '$lib/components/ui/Icon.svelte';
	import LoadLine from './ui/LoadLine.svelte';
	import Notice from './ui/Notice.svelte';
	import Menu from '$lib/components/ui/Menu.svelte';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import DMMessageView from './DMMessageView.svelte';
	import GroupAvatar from './GroupAvatar.svelte';
	import GroupSettingsPanel from './GroupSettingsPanel.svelte';
	import CreateGroupModal from './CreateGroupModal.svelte';
	import type { User, Channel, Message } from '$lib/socket';
	import { pinnedDmIdsStore, setPinnedDm, togglePinnedDm } from '$lib/pinDms';
	import { getUserIdentityKey } from '$lib/localNicknames';
	import { buildDmDirectoryUsers, getDmDirectoryKey } from '$lib/dmUserDirectory';
	import { hasBotMember } from '$lib/dm/botSwitch';
	import { buildDmPlaceholderChannel, findExistingDmChannel, getDmStableUserId, resolveDmOtherUser, sortConversations } from '$lib/dmConversations';
	import { mediaUrl } from '$lib/mediaUrl';
	import { inkFor } from '$lib/theme/identity';
	import ProfileName from './ProfileName.svelte';
	import ProfileMedia from './ProfileMedia.svelte';
	import { conversationRowWords, lastMessageWords, livePresenceForUser } from '$lib/dmPresentation';
	import { isCovered } from '$lib/spoilers';
	import type { Translate } from '$lib/i18n/translate';

	const directoryKeys = directoryNavigation();
	type ConversationAction = {
		id: 'voice' | 'video' | 'remove';
		label: string;
		title: string;
		icon: ContextMenuIcon;
		glyph: IconName;
		danger?: boolean;
		showInline?: boolean;
		onSelect: () => void | Promise<void>;
	};
	type ConversationFilter = 'all' | 'unread' | 'groups';
	type ConversationRow = {
		id: string;
		channel: Channel;
		other: User | null;
		isGroup: boolean;
		name: string;
		initial: string;
		color: string;
		presence: 'active' | 'away' | 'busy' | 'offline' | 'unavailable';
		preview: string;
		time: string;
		unread: number;
		pinned: boolean;
		selected: boolean;
		actions: ConversationAction[];
		/** The row's style: identity ink, plus how many buttons the hover tray holds. */
		style: string;
		ariaLabel: string;
	};

	const FILTER_LABELS: Record<ConversationFilter, string> = { all: 'dm.filter_all', unread: 'dm.filter_unread', groups: 'dm.filter_groups' };

	const dispatch = createEventDispatcher<{
		openSettings: { paymentSurface: 'connections' };
	}>();

	let searchQuery = '';
	let conversationQuery = '';
	let conversationFilter: ConversationFilter = 'all';
	let showNewDM = false;
	/** The server lets only registered members start conversations or groups. */
	$: viewerIsGuest = isGuestAccount($currentUser);
	let creatingDmKey: string | null = null;
	let createDmError = '';
	let showCreateGroup = false;
	let showGroupSettings = false;
	let showContextMenu = false;
	let contextMenuX = 0;
	let contextMenuY = 0;
	let contextMenuChannel: Channel | null = null;
	let contextMenuUser: User | null = null;

	$: selectedDmId = $layoutStore.selectedDmChannelId;
	$: selectedGroup = $layoutStore.selectedGroupChannel;
	$: isKeepNotesSelected = selectedDmId === NOTES_DM_ID;
	$: selectedDmChannel = selectedDmId ? $channels.find(ch => ch.id === selectedDmId) || null : null;
	$: dmOther = selectedDmChannel?.type === 'dm'
		? resolveDmOtherUser(selectedDmChannel, $currentUser, $users, $serverMembers)
		: null;


	// Keep selectedGroup in sync with channels store (so avatar/member changes reflect)
	$: activeGroup = selectedGroup ? $channels.find(ch => ch.id === selectedGroup.id) || selectedGroup : null;

	$: dmConversationChannels = $channels.filter((ch) => ch.type === 'dm' || ch.type === 'group');
	$: pinnedDmSet = new Set($pinnedDmIdsStore);
	$: dmChannels = sortConversations(dmConversationChannels, pinnedDmSet, $channelMessages, $currentUser, $users, $serverMembers);

	$: filteredUsers = buildDmDirectoryUsers({
		onlineUsers: $users,
		serverMembers: listedMembers($serverMembers),
		currentUser: $currentUser,
		searchQuery
	});

	// Rows are built here, not in the template: every store they read is named in this statement,
	// so Svelte re-derives them when messages, unread counts, presence, the theme or the language change.
	$: conversationRows = buildConversationRows(
		dmChannels,
		$channelMessages,
		$channelUnreadCounts,
		$users,
		$serverMembers,
		$currentUser,
		$connected,
		$inkFor,
		pinnedDmSet,
		selectedDmId,
		conversationQuery,
		conversationFilter,
		viewerIsGuest,
		$isCovered,
		$_
	);
	$: filterApplied = conversationFilter !== 'all';
	$: listFiltered = filterApplied || conversationQuery.trim() !== '';

	function getOtherUser(channel: Channel): User | null {
		return resolveDmOtherUser(channel, $currentUser, $users, $serverMembers);
	}

	function initialOf(name: string): string {
		const first = Array.from(name.trim())[0];
		return first ? first.toLocaleUpperCase() : '?';
	}

	function relativeTime(messages: Record<string, Message[]>, channelId: string, t: Translate): string {
		const msgs = messages[channelId] || [];
		if (msgs.length === 0) return '';
		const ts = msgs[msgs.length - 1].timestamp ?? 0;
		if (!ts) return '';
		const diff = Date.now() - ts;
		if (diff < 60000) return t('dm.time_now');
		if (diff < 3600000) return t('dm.time_m', { values: { count: Math.floor(diff / 60000) } });
		if (diff < 86400000) return t('dm.time_h', { values: { count: Math.floor(diff / 3600000) } });
		return t('dm.time_d', { values: { count: Math.floor(diff / 86400000) } });
	}

	function buildConversationRows(
		list: Channel[],
		messages: Record<string, Message[]>,
		unreadCounts: Record<string, number>,
		liveUsers: User[],
		members: User[],
		self: User | null,
		isConnected: boolean,
		ink: (color: string | null | undefined) => string,
		pinned: Set<string>,
		selectedId: string | null,
		query: string,
		filter: ConversationFilter,
		guest: boolean,
		covered: typeof $isCovered,
		t: Translate
	): ConversationRow[] {
		const needle = query.trim().toLowerCase();
		const rows: ConversationRow[] = [];
		for (const channel of list) {
			const isGroup = channel.type === 'group';
			const other = isGroup ? null : resolveDmOtherUser(channel, self, liveUsers, members);
			if (!isGroup && !other) continue;
			const unread = unreadCounts[channel.id] || 0;
			if (filter === 'groups' && !isGroup) continue;
			if (filter === 'unread' && unread === 0) continue;
			const name = isGroup ? channel.name || t('channel_type.group') : other!.username;
			if (needle) {
				const haystack = [name, other?.handle || '', ...(isGroup ? (channel.memberUsers || []).map((member) => member.username) : [])].join(' ').toLowerCase();
				if (!haystack.includes(needle)) continue;
			}
			const color = isGroup ? '' : other!.roleColor || other!.color || '';
			const presence = isGroup ? 'unavailable' : livePresenceForUser(other, liveUsers, isConnected);
			const isPinned = pinned.has(channel.id);
			const time = relativeTime(messages, channel.id, t);
			const actions = getInlineActions(channel, other, guest, t);
			// The hover tray holds every non-danger action plus More.
			const trayButtons = actions.filter((action) => !action.danger).length + 1;
			const inkStyle = ink(color);
			rows.push({
				id: channel.id,
				channel,
				other,
				isGroup,
				name,
				initial: initialOf(name),
				color,
				presence,
				...conversationRowWords({
					name, isGroup, presence, unread, pinned: isPinned,
					memberCount: channel.members?.length || 0,
					preview: lastMessageWords(messages[channel.id], channel, self, covered, t)
				}, t),
				time,
				unread,
				pinned: isPinned,
				selected: selectedId === channel.id,
				actions,
				style: `${inkStyle}${inkStyle && !inkStyle.trimEnd().endsWith(';') ? ';' : ''}--dm-tray-n: ${trayButtons}`
			});
		}
		return rows;
	}

	function selectConversation(channel: Channel) {
		showGroupSettings = false;
		if (channel.type === 'group') {
			layoutStore.openGroupDM(channel.id, channel);
		} else {
			const other = getOtherUser(channel);
			if (other) {
				layoutStore.openDM(channel.id, other);
			}
		}
		joinChannel(channel.id);
	}

	function upsertLocalDmPlaceholder(channel: Channel): Channel {
		channels.update((allChannels) => {
			const existing = allChannels.find((candidate) => candidate.id === channel.id);
			if (existing) return allChannels.map((candidate) => (candidate.id === channel.id ? { ...candidate, ...channel } : candidate));
			return [...allChannels, channel];
		});
		return channel;
	}

	function isSelfUser(user: User): boolean {
		const selfStableId = getDmStableUserId($currentUser);
		const targetStableId = getDmStableUserId(user);
		return Boolean(selfStableId && targetStableId && selfStableId === targetStableId);
	}

	async function startDMWith(user: User) {
		createDmError = '';
		if (isSelfUser(user)) return;
		const targetKey = getDmDirectoryKey(user);
		const existing = findExistingDmChannel($channels || [], user);
		showNewDM = false;
		searchQuery = '';
		if (existing) {
			selectConversation(existing);
			return;
		}

		creatingDmKey = targetKey;
		const result = await createDM(targetKey);
		if (creatingDmKey !== targetKey) return;
		creatingDmKey = null;

		const created =
			(result.ok ? result.channel : undefined) ||
			(result.channelId ? ($channels || []).find((channel) => channel.id === result.channelId) : null) ||
			findExistingDmChannel($channels || [], user) ||
			(result.channelId ? upsertLocalDmPlaceholder(buildDmPlaceholderChannel(result.channelId, user, $currentUser)) : null);

		if (created) {
			selectConversation(created);
			return;
		}

		// Plain words; the server's own text goes to the log, never the screen.
		const serverError = result.ok ? '' : (result as { ok: false; error: string }).error;
		if (serverError) console.warn('[DMs] Could not start a conversation:', serverError);
		createDmError = result.ok
			? $_('dm.created_pending')
			: $_(dmRefusalKey(serverError) ?? 'dm_hub.pending_failed');
		showNewDM = true;
	}

	async function handleDeleteOrLeave(channel: Channel) {
		if (channel.type === 'group') {
			const leave = await confirmAction({
				title: $_('dm.leave_group_title'),
				body: $_('dm.leave_group_body', { values: { name: channel.name || $_('dm.this_group') } }),
				confirm: $_('dm.leave_group_confirm'),
				danger: true
			});
			if (!leave) return;
			try {
				await leaveGroup(channel.id);
				setPinnedDm(channel.id, false);
			} catch (error) {
				console.error('[DMs] leaving the group failed', error);
				showToast($_('dm.leave_group_failed'), 'error');
			}
			// group-removed owns the targeted surface cleanup, never this click.
			return;
		}
		const remove = await confirmAction({
			title: $_('dm.delete_title'),
			body: $_(hasBotMember(channel.members ?? [], [...$serverMembers, ...$users]) ? 'dm.delete_body_bot' : 'dm.delete_body'),
			confirm: $_('dm.delete_confirm'),
			danger: true
		});
		if (!remove) return;
		const wasSelected = selectedDmId === channel.id;
		// A refused delete (for example a timed-out participant) keeps the DM
		// open and says why; only an accepted or queued delete closes it.
		const result = await deleteDM(channel.id);
		if (result.ok === false) {
			showToast(result.error, 'error');
			return;
		}
		setPinnedDm(channel.id, false);
		if (wasSelected) layoutStore.closeRightDm();
	}

	async function startDMQuickCall(user: User, withVideo: boolean) {
		if (!$socket || !user) return;
		try {
			await startCall($socket, getUserIdentityKey(user), withVideo, { scope: 'dm', displayName: user.username });
		} catch (error) {
			// Every other failure was already said by startCall itself.
			console.warn(`[Call] DM quick ${withVideo ? 'video' : 'voice'} call failed to start:`, error);
			const refused = callRefusalKey(error);
			if (refused) showToast($_(refused), 'error');
		}
	}

	async function startGroupQuickCall(channel: Channel, withVideo: boolean) {
		if (!$socket || channel.type !== 'group') return;
		try {
			const myStableId = $currentUser?.dbUserId ? `user-${$currentUser.dbUserId}` : $currentUser?.id;
			const invitees = new Map<string, GroupCallRingingTarget>();
			for (const memberId of channel.members || []) {
				if (!memberId || memberId === myStableId) continue;
				if (memberId.startsWith('user-')) {
					const dbUserId = Number.parseInt(memberId.substring(5), 10);
					const member = [...$users, ...$serverMembers].find((u) => u.dbUserId === dbUserId);
					invitees.set(memberId, { stableUserId: memberId, username: member?.username || $_('upop.role_member') });
					continue;
				}
				const member = [...$users, ...$serverMembers].find((u) => u.id === memberId);
				if (member) {
					const stableUserId = typeof member.dbUserId === 'number' ? `user-${member.dbUserId}` : member.id;
					invitees.set(stableUserId, { stableUserId, username: member.username });
				}
			}

			await startGroupCall($socket, channel.id, channel.name || $_('channel_type.group'), withVideo, {
				localDisplayName: $currentUser?.username || $_('dmconv.user_suffix', { values: { brand: brandName } }),
				invitees: Array.from(invitees.values())
			});
		} catch (error) {
			console.warn(`[Call] group ${withVideo ? 'video' : 'voice'} call failed to start:`, error);
			showToast($_(callRefusalKey(error)
				?? (withVideo ? 'dm.call_video_failed_perm' : 'dm.call_failed_perm')), 'error');
		}
	}

	function buildConversationActions(channel: Channel, other: User | null, guest: boolean, t: Translate): ConversationAction[] {
		const actions: ConversationAction[] = [];

		if (channel.type === 'dm' && other && !guest) {
			actions.push(
				{
					id: 'voice',
					label: t('user.voice_call'),
					title: t('dm.call_title', { values: { name: other.username } }),
					icon: 'phone',
					glyph: 'phone',
					showInline: true,
					onSelect: () => startDMQuickCall(other, false)
				},
				{
					id: 'video',
					label: t('user.video_call'),
					title: t('dm.video_call_title', { values: { name: other.username } }),
					icon: 'video',
					glyph: 'video',
					showInline: true,
					onSelect: () => startDMQuickCall(other, true)
				}
			);
		} else if (channel.type === 'group') {
			actions.push(
				{
					id: 'voice',
					label: t('user.voice_call'),
					title: t('dm.call_title', { values: { name: channel.name || t('dm.group_lower') } }),
					icon: 'phone',
					glyph: 'phone',
					showInline: true,
					onSelect: () => startGroupQuickCall(channel, false)
				},
				{
					id: 'video',
					label: t('user.video_call'),
					title: t('dm.video_call_title', { values: { name: channel.name || t('dm.group_lower') } }),
					icon: 'video',
					glyph: 'video',
					showInline: true,
					onSelect: () => startGroupQuickCall(channel, true)
				}
			);
		}

		actions.push({
			id: 'remove',
			label: channel.type === 'group' ? t('dm.leave_group_confirm') : t('dm.delete_confirm'),
			title: channel.type === 'group' ? t('dm.leave_title', { values: { name: channel.name || t('dm.group_lower') } }) : t('dm.delete_with', { values: { name: other?.username || t('dm.this_person') } }),
			icon: channel.type === 'group' ? 'log-out' : 'trash-2',
			glyph: channel.type === 'group' ? 'logout' : 'trash',
			danger: true,
			showInline: true,
			onSelect: () => handleDeleteOrLeave(channel)
		});

		return actions;
	}

	function getInlineActions(channel: Channel, other: User | null, guest: boolean, t: Translate): ConversationAction[] {
		return buildConversationActions(channel, other, guest, t).filter((action) => action.showInline);
	}

	function toggleConversationPin(channelId: string): void {
		togglePinnedDm(channelId);
	}

	/** Why nobody can be called right now: the same rule as startCall, which would refuse. A voice room does not count. */
	$: callBlockedWord = $activeCallSessionId || $outgoingCall || $incomingCall ? $_('dmconv.another_call') : '';
	$: headerActions = selectedDmChannel ? getInlineActions(selectedDmChannel, dmOther, viewerIsGuest, $_) : [];
	$: headerCallActions = headerActions.filter((action) => action.id === 'voice' || action.id === 'video');
	$: headerRemoveAction = headerActions.find((action) => action.id === 'remove');
	$: activeHeaderTitle = activeGroup?.name || (isKeepNotesSelected ? $_('places.notes') : dmOther?.username || $_('chat.dm.badge'));

	function openContextMenu(event: MouseEvent, channel: Channel, other: User | null = null) {
		event.preventDefault();
		event.stopPropagation();
		contextMenuChannel = channel;
		contextMenuUser = other;
		contextMenuX = event.clientX;
		contextMenuY = event.clientY;
		showContextMenu = true;
	}

	function openRowMenu(event: MouseEvent, channel: Channel, other: User | null = null) {
		event.stopPropagation();
		const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
		contextMenuChannel = channel;
		contextMenuUser = other;
		contextMenuX = rect.right;
		contextMenuY = rect.bottom;
		showContextMenu = true;
	}

	function handleConversationLongPress(event: TouchEvent, channel: Channel, other: User | null = null) {
		const touch = event.touches?.[0] || event.changedTouches?.[0];
		if (!touch) return;
		const syntheticEvent = new MouseEvent('contextmenu', {
			clientX: touch.clientX,
			clientY: touch.clientY,
			bubbles: true
		});
		openContextMenu(syntheticEvent, channel, other);
	}

	function closeContextMenu() {
		showContextMenu = false;
		contextMenuChannel = null;
		contextMenuUser = null;
	}

	function toggleGroupSettings() {
		showGroupSettings = !showGroupSettings;
	}

	function backToList() {
		showGroupSettings = false;
		layoutStore.closeRightDm();
	}

	$: contextMenuItems = buildContextMenuItems(contextMenuChannel, contextMenuUser, pinnedDmSet, callBlockedWord, viewerIsGuest, $_);
	$: headerActionMenuItems = buildHeaderActionMenuItems({ headerRemoveAction, activeGroup, selectedDmId, isKeepNotesSelected, showGroupSettings, t: $_ });
	$: filterMenuItems = [
		{ id: 'k-show', type: 'kicker', label: $_('panels.show') },
		...(['all', 'unread', 'groups'] as const).map((value) => ({
			id: `filter:${value}`,
			label: $_(FILTER_LABELS[value]),
			role: 'menuitemradio' as const,
			checked: conversationFilter === value
		}))
	] satisfies MenuEntry[];
	$: newConversationItems = [
		{ id: 'new-dm', label: $_('panels.new_message'), icon: 'chat', onSelect: () => { createDmError = ''; showNewDM = true; } },
		{ id: 'new-group', label: $_('dm.new_group'), icon: 'users', onSelect: () => { showCreateGroup = true; } }
	] satisfies MenuEntry[];

	function handleFilterSelect(id: string): void {
		const value = id.slice('filter:'.length);
		if (value === 'all' || value === 'unread' || value === 'groups') conversationFilter = value;
	}

	function clearListFilters(): void {
		conversationQuery = '';
		conversationFilter = 'all';
	}

	function buildContextMenuItems(contextMenuChannel: Channel | null, contextMenuUser: User | null, pinned: Set<string>, blocked: string, guest: boolean, t: Translate): MenuEntry[] {
		if (!contextMenuChannel) return [];
		const channel = contextMenuChannel;
		const actions = buildConversationActions(channel, contextMenuUser, guest, t);

		const items: MenuEntry[] = [
			{
				id: 'open',
				label: t('dm.open_conversation'),
				icon: 'chat',
				onSelect: () => selectConversation(channel)
			},
			{
				id: 'pin-toggle',
				label: pinned.has(channel.id) ? t('dm.unpin') : t('dm.pin'),
				icon: 'pin',
				onSelect: () => toggleConversationPin(channel.id)
			}
		];
		for (const action of actions) {
			items.push({
				id: action.id,
				label: action.label,
				icon: action.glyph,
				danger: action.danger,
				disabled: !action.danger && Boolean(blocked),
				hint: action.danger ? undefined : blocked || undefined,
				onSelect: action.onSelect
			});
		}

		return items;
	}

	function buildHeaderActionMenuItems({ headerRemoveAction, activeGroup, selectedDmId, isKeepNotesSelected, showGroupSettings, t }: {
		headerRemoveAction: ConversationAction | undefined; activeGroup: Channel | null;
		selectedDmId: string | null; isKeepNotesSelected: boolean; showGroupSettings: boolean; t: Translate;
	}): MenuEntry[] {
		const items: MenuEntry[] = [];
		if (selectedDmId && !isKeepNotesSelected) items.push({
			id: 'header-find-game', label: t('dm.find_game'), icon: 'gamepad',
			onSelect: () => openGames({ channelId: selectedDmId, tab: 'match' })
		});
		if (activeGroup) {
			items.push({
				id: 'header-group-settings',
				label: showGroupSettings ? t('dm.back_to_messages') : t('dm.group_settings'),
				icon: 'gear',
				onSelect: toggleGroupSettings
			});
		}
		if (headerRemoveAction) {
			items.push({
				id: 'header-remove',
				label: headerRemoveAction.label,
				icon: headerRemoveAction.glyph,
				danger: true,
				onSelect: headerRemoveAction.onSelect
			});
		}
		return items;
	}
</script>

<div class="dm-tab">
	{#if selectedDmId && (isKeepNotesSelected || dmOther || activeGroup)}
		<!-- Active conversation: its row B (40px) names it and holds its actions. -->
		<div class="dm-tab-active">
			<div class="dm-rowb dm-active-head">
				<button type="button" class="w-ibtn w-ibtn--sm" on:click={backToList} title={$_('dm.all_dms')} aria-label={$_('dm.back_to_all')}>
					<Icon name="chevLeft" size={16} />
				</button>
				<span class="dm-head-title" title={activeHeaderTitle}>
					{#if !activeGroup && !isKeepNotesSelected && dmOther}
						<ProfileName username={activeHeaderTitle} font={dmOther.usernameFont} color={dmOther.roleColor || dmOther.color} />
					{:else}
						{activeHeaderTitle}
					{/if}
				</span>
				{#if isKeepNotesSelected}
					<span class="w-tag dm-head-tag">{$_('locality.only_you_device')}</span>
				{/if}
				{#each headerCallActions as action (action.id)}
					<button type="button" class="w-ibtn w-ibtn--sm" on:click={action.onSelect} disabled={Boolean(callBlockedWord)} title={callBlockedWord ? `${action.title} · ${callBlockedWord}` : action.title} aria-label={action.title}>
						<Icon name={action.glyph} size={16} />
					</button>
				{/each}
				{#if headerActionMenuItems.length > 0}
					<Menu
						items={headerActionMenuItems}
						label={$_('dm.conversation_actions')}
						triggerLabel={$_('dm.conversation_actions')}
						class="w-ibtn w-ibtn--sm"
						align="end"
						heading={activeHeaderTitle}
					>
						<Icon name="more" size={16} />
					</Menu>
				{/if}
			</div>
			<div class="dm-tab-messages">
				{#if showGroupSettings && activeGroup}
					<GroupSettingsPanel channel={activeGroup} />
				{:else if isKeepNotesSelected}
					<!-- Notes bring a whole text editor with them; talking to someone does not need it. -->
					{#await import('./KeepNotesView.svelte')}
						<div class="dm-tab-wait"><LoadLine label={$_('panel_host.loading', { values: { panel: $_('places.notes') } })} /></div>
					{:then module}
						<svelte:component this={module.default} />
					{:catch}
						<Notice title={$_('panel_host.failed')} text={$_('panel_host.failed_hint')} />
					{/await}
				{:else if activeGroup}
					<DMMessageView
						channelId={selectedDmId}
						otherUser={activeGroup.memberUsers?.[0] || { id: '', username: activeGroup.name, color: '', status: 'offline' }}
						channel={activeGroup}
						on:openSettings={(event) => dispatch('openSettings', event.detail)}
					/>
				{:else if dmOther}
					<DMMessageView
						channelId={selectedDmId}
						otherUser={dmOther}
						channel={selectedDmChannel || undefined}
						on:openSettings={(event) => dispatch('openSettings', event.detail)}
					/>
				{/if}
			</div>
		</div>
	{:else}
		<!-- DM list: row B is search + filter + new conversation. -->
		<div class="dm-tab-list">
			<div class="dm-rowb">
				<label class="w-field w-field--chrome dm-find">
					<Icon name="search" size={16} />
					<input type="search" bind:value={conversationQuery} placeholder={$_('panels.search_dms')} aria-label={$_('panels.search_dms')} autocomplete="off" spellcheck="false" />
				</label>
				<Menu
					items={filterMenuItems}
					label={$_('dm.show_conversations')}
					triggerLabel={filterApplied ? $_('dm.filter_showing', { values: { filter: $_(FILTER_LABELS[conversationFilter]).toLowerCase() } }) : $_('dm.filter_dms')}
					class={filterApplied ? 'w-ibtn w-ibtn--edge w-ibtn--dot dm-ibtn' : 'w-ibtn w-ibtn--edge dm-ibtn'}
					align="end"
					heading={$_('shell.mobile.messages')}
					onselect={handleFilterSelect}
				>
					<Icon name="sliders" />
				</Menu>
				{#if !viewerIsGuest}
					<Menu items={newConversationItems} label={$_('dm.new_conversation')} triggerLabel={$_('dm.new_conversation')} class="w-ibtn w-ibtn--edge dm-ibtn" align="end" heading={$_('dm.new_conversation')}>
						<Icon name="plus" />
					</Menu>
				{/if}
			</div>
			{#if filterApplied}
				<div class="dm-chips">
					<span class="w-tag dm-chip">
						{$_('dm.filter_only', { values: { filter: $_(FILTER_LABELS[conversationFilter]) } })}
						<button type="button" class="dm-chip-clear" aria-label={$_('dm.show_all_convos')} on:click={() => (conversationFilter = 'all')}>
							<Icon name="x" size={12} />
						</button>
					</span>
				</div>
			{/if}

			{#if showNewDM}
				<div class="dm-new-panel">
					<div class="dm-new-head">
						<span class="w-kicker">{$_('panels.new_message')}</span>
						<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('dm.close_new_message')} on:click={() => { showNewDM = false; searchQuery = ''; createDmError = ''; }}>
							<Icon name="x" size={16} />
						</button>
					</div>
					<label class="w-field w-field--chrome dm-find">
						<Icon name="user" size={16} />
						<input use:directoryKeys.field type="search" bind:value={searchQuery} placeholder={$_('dm.find_person')} aria-label={$_('dm.find_person_to_message')} autocomplete="off" spellcheck="false" />
					</label>
					{#if createDmError}
						<p class="dm-new-error" role="alert"><Icon name="alert" size={14} />{createDmError}</p>
					{/if}
					<div class="dm-new-list" use:directoryKeys.list>
						{#each filteredUsers as user (getDmDirectoryKey(user))}
							<button type="button" class="dm-new-user" style={$inkFor(user.roleColor || user.color)} disabled={creatingDmKey === getDmDirectoryKey(user)} aria-busy={creatingDmKey === getDmDirectoryKey(user)} on:click={() => startDMWith(user)}>
								{#if user.profilePicture}
									<ProfileMedia src={mediaUrl(user.profilePicture)} decorative class="dm-stamp dm-stamp--sm" />
								{:else}
									<span class="dm-stamp dm-stamp--sm" aria-hidden="true">{user.username.charAt(0).toUpperCase()}</span>
								{/if}
								<span class="dm-new-name"><ProfileName username={user.username} font={user.usernameFont} color={user.roleColor || user.color} /></span>
								{#if user.handle}<span class="dm-new-handle">@{user.handle}</span>{/if}
							</button>
						{:else}
							<p class="dm-empty-search">{$_('dm.no_match', { values: { query: searchQuery.trim() } })}</p>
						{/each}
					</div>
				</div>
			{/if}

			<div class="dm-conversations">
				{#each conversationRows as row (row.id)}
					<div
						class="dm-row-shell"
						class:is-selected={row.selected}
						style={row.style}
						use:longpress={{ onLongPress: (e) => handleConversationLongPress(e, row.channel, row.other) }}
					>
						<button
							type="button"
							class="dm-row"
							aria-label={row.ariaLabel}
							aria-current={row.selected ? 'true' : undefined}
							on:click={() => selectConversation(row.channel)}
							on:contextmenu={(e) => openContextMenu(e, row.channel, row.other)}
						>
							<span class="dm-row-av">
								{#if row.isGroup}
									<GroupAvatar channel={row.channel} size={32} />
								{:else if row.other?.profilePicture}
									<ProfileMedia src={mediaUrl(row.other.profilePicture)} decorative class="dm-stamp" />
								{:else}
									<span class="dm-stamp" aria-hidden="true">{row.initial}</span>
								{/if}
								{#if row.presence === 'active' || row.presence === 'away' || row.presence === 'busy'}
									<span class="dm-presence" data-presence={row.presence} aria-hidden="true"></span>
								{/if}
							</span>
							<span class="dm-row-text">
								<span class="dm-row-top">
									<span class="dm-row-name">
										{#if row.isGroup}{row.name}{:else if row.other}<ProfileName username={row.name} font={row.other.usernameFont} color={row.color} />{/if}
									</span>
									{#if row.pinned}<span class="dm-row-pin" title={$_('dm.pinned')}><Icon name="pin" size={12} /></span>{/if}
									{#if row.time}<span class="dm-row-time">{row.time}</span>{/if}
								</span>
								<span class="dm-row-bottom">
									<span class="dm-row-preview">{row.preview}</span>
									{#if row.unread > 0}<span class="w-badge w-badge--sm dm-row-badge" aria-hidden="true">{row.unread > 99 ? '99+' : row.unread}</span>{/if}
								</span>
							</span>
						</button>
						<span class="dm-row-tray">
							{#each row.actions.filter((action) => !action.danger) as action (action.id)}
								<button type="button" class="w-ibtn w-ibtn--sm" disabled={Boolean(callBlockedWord)} title={callBlockedWord ? `${action.title} · ${callBlockedWord}` : action.title} aria-label={action.title} on:click|stopPropagation={action.onSelect}>
									<Icon name={action.glyph} size={16} />
								</button>
							{/each}
							<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('dm.more_for', { values: { name: row.name } })} aria-haspopup="menu" on:click={(e) => openRowMenu(e, row.channel, row.other)}>
								<Icon name="more" size={16} />
							</button>
						</span>
					</div>
				{:else}
					{#if listFiltered}
						<EmptyState
							class="dm-empty"
							as="p"
							icon="dm"
							title={$_('dm.empty_match_title')}
							text={conversationQuery.trim() ? $_('dm.try_another') : $_('dm.empty_filter_text', { values: { filter: $_(FILTER_LABELS[conversationFilter]).toLowerCase() } })}
							action={$_('dm.show_all')}
							onaction={clearListFilters}
						/>
					{:else}
						<EmptyState
							class="dm-empty"
							as="p"
							icon="dm"
							title={$_('dm.empty_none_title')}
							text={viewerIsGuest ? $_('dm_hub.guest_text') : $_('dm.empty_none_text')}
							action={viewerIsGuest ? undefined : $_('panels.new_message')}
							onaction={() => { showNewDM = true; }}
						/>
					{/if}
				{/each}
			</div>
		</div>
	{/if}

	<ContextMenu
		open={showContextMenu && !!contextMenuChannel}
		x={contextMenuX}
		y={contextMenuY}
		items={contextMenuItems}
		ariaLabel={$_('dm.conversation_actions')}
		headerLabel={contextMenuChannel?.type === 'group' ? contextMenuChannel?.name || null : contextMenuUser?.username || null}
		on:close={closeContextMenu}
	/>
</div>

<CreateGroupModal bind:isOpen={showCreateGroup} />

<style>
	/* DMs companion (design contract §7.21 frame, §8.4 DMs, §7.11 rows). Roles and kit only. */
	.dm-tab,
	.dm-tab-active,
	.dm-tab-list {
		display: flex;
		flex-direction: column;
		height: 100%;
		min-height: 0;
		color: var(--w-text);
		font: var(--w-t-ui);
	}

	/* Row B: the masthead rule at y = 96 under the frame's 56px title row. */
	.dm-rowb {
		display: flex;
		flex: none;
		align-items: center;
		gap: 8px;
		box-sizing: border-box;
		height: var(--w-head-b);
		padding: 0 12px 8px 20px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.dm-active-head {
		gap: 4px;
		padding-left: 12px;
	}
	.dm-find {
		flex: 1 1 auto;
		cursor: text;
	}
	:global(:root) .dm-find > input[type='search'] {
		min-height: 0;
		height: 100%;
		padding: 0;
		border: 0;
		border-radius: 0;
		background: transparent;
		box-shadow: none;
		color: var(--w-text);
		font: inherit;
		text-overflow: ellipsis;
		outline: none;
		appearance: none;
	}
	.dm-tab :global(.dm-ibtn) {
		--w-ibtn-ring: var(--w-bg2);
	}
	/* DMTab's own icon buttons only: the conversation, its composer and Group settings inside
	   this panel keep their own focus and touch rules. */
	.dm-rowb :global(.w-ibtn:focus-visible),
	.dm-new-head :global(.w-ibtn:focus-visible),
	.dm-row-tray :global(.w-ibtn:focus-visible),
	.dm-chip-clear:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: 2px;
	}
	.dm-head-title {
		flex: 1 1 auto;
		min-width: 0;
		overflow: hidden;
		margin-left: 4px;
		color: var(--w-text);
		font: var(--w-t-label);
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.dm-head-tag {
		flex: none;
	}

	.dm-chips {
		display: flex;
		flex: none;
		padding: 8px 16px 0 20px;
	}
	.dm-chip {
		gap: 4px;
		padding-inline-end: 3px;
		color: var(--w-text);
	}
	.dm-chip-clear {
		position: relative;
		display: inline-grid;
		place-items: center;
		width: 18px;
		height: 18px;
		margin: 0;
		padding: 0;
		border: 0;
		border-radius: var(--w-pill);
		background: transparent;
		color: var(--w-mute);
		cursor: pointer;
	}
	.dm-chip-clear:hover {
		background: var(--w-raise);
		color: var(--w-text);
	}
	/* The drawn circle stays 18px; its target is 24px (WCAG 2.5.8), 44px under a coarse pointer. */
	.dm-chip-clear::before {
		content: '';
		position: absolute;
		top: 50%;
		left: 50%;
		width: 24px;
		height: 24px;
		translate: -50% -50%;
	}

	.dm-tab-wait {
		position: relative;
		height: 2px;
	}
	.dm-tab-messages {
		flex: 1;
		min-height: 0;
	}

	/* ---------- new message ---------- */
	.dm-new-panel {
		display: flex;
		flex: none;
		flex-direction: column;
		gap: 8px;
		padding: 12px 12px 12px 20px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.dm-new-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		height: 28px;
	}
	.dm-new-error {
		display: flex;
		align-items: flex-start;
		gap: 6px;
		margin: 0;
		color: var(--w-danger);
		font: var(--w-t-small);
	}
	.dm-new-error :global(svg) {
		flex: none;
		margin-top: 2px;
	}
	.dm-new-list {
		max-height: 200px;
		margin: 0 -8px;
		overflow-y: auto;
	}
	.dm-new-user {
		display: grid;
		grid-template-columns: 24px minmax(0, auto) minmax(0, 1fr);
		align-items: center;
		column-gap: 10px;
		box-sizing: border-box;
		width: 100%;
		min-height: 40px;
		margin: 0;
		padding: 0 8px;
		border: 0;
		border-radius: var(--radius-md);
		background: transparent;
		color: var(--w-text);
		font: inherit;
		text-align: start;
		cursor: pointer;
		transition: background-color var(--w-dur-1) var(--w-ease);
	}
	.dm-new-user:hover:not(:disabled) {
		background: color-mix(in srgb, var(--w-raise) 70%, transparent);
	}
	.dm-new-user:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}
	.dm-new-user:disabled {
		opacity: 0.6;
		cursor: progress;
	}
	.dm-new-name {
		min-width: 0;
		overflow: hidden;
		font: var(--w-t-label);
		white-space: nowrap;
	}
	.dm-new-handle {
		min-width: 0;
		overflow: hidden;
		color: var(--w-faint);
		font: var(--w-t-mono);
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.dm-empty-search {
		margin: 0;
		padding: 8px;
		color: var(--w-mute);
		font: var(--w-t-small);
	}

	/* ---------- conversation rows: 52px, stamp 32 ---------- */
	.dm-conversations {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		padding: 8px 0 16px;
	}
	.dm-row-shell {
		--dm-surface: var(--w-bg2);
		position: relative;
		margin: 0 8px;
	}
	.dm-row {
		display: grid;
		grid-template-columns: 32px minmax(0, 1fr);
		align-items: center;
		column-gap: 12px;
		box-sizing: border-box;
		width: 100%;
		min-height: 52px;
		margin: 0;
		padding: 6px 12px;
		border: 0;
		border-radius: var(--radius-md);
		background: transparent;
		color: var(--w-text);
		font: inherit;
		text-align: start;
		cursor: pointer;
		transition: background-color var(--w-dur-1) var(--w-ease), box-shadow var(--w-dur-1) var(--w-ease);
	}
	.dm-row-shell:hover {
		--dm-surface: color-mix(in srgb, var(--w-raise) 70%, var(--w-bg2));
	}
	.dm-row-shell:hover .dm-row {
		background: color-mix(in srgb, var(--w-raise) 70%, transparent);
	}
	.dm-row-shell.is-selected {
		--dm-surface: var(--w-raise);
	}
	.dm-row-shell.is-selected .dm-row {
		background: var(--w-raise);
	}
	.dm-row:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}
	/* High Contrast: hover is a ring, not a fill; the selected row keeps its fill under the ring. */
	:global(:root[data-char='contrast']) .dm-row-shell:not(.is-selected):hover .dm-row {
		background: transparent;
	}
	:global(:root[data-char='contrast']) .dm-row-shell:hover .dm-row,
	:global(:root[data-char='contrast']) .dm-row-shell.is-selected .dm-row {
		box-shadow: inset 0 0 0 1px var(--w-line-strong);
	}
	:global(:root[data-char='contrast']) .dm-row-shell:not(.is-selected):hover {
		--dm-surface: var(--w-bg2);
	}

	.dm-row-av {
		position: relative;
		display: block;
		width: 32px;
		height: 32px;
	}
	.dm-tab :global(.dm-stamp) {
		display: grid;
		place-items: center;
		box-sizing: border-box;
		width: 32px;
		height: 32px;
		border-radius: var(--w-avr);
		background: var(--disc, var(--w-raise));
		color: var(--on, var(--w-text));
		font: 600 calc(14px * var(--w-fs)) / 1 var(--w-serif);
		object-fit: cover;
		user-select: none;
	}
	.dm-tab :global(.dm-stamp--sm) {
		width: 24px;
		height: 24px;
		font: 500 calc(11px * var(--w-fs)) / 1 var(--w-sans);
	}
	.dm-presence {
		position: absolute;
		right: -2px;
		bottom: -2px;
		box-sizing: border-box;
		width: 10px;
		height: 10px;
		border-radius: var(--w-avr);
		background: var(--w-online);
		box-shadow: 0 0 0 2px var(--dm-surface);
	}
	.dm-presence[data-presence='away'] {
		background: var(--w-warn);
	}
	.dm-presence[data-presence='busy'] {
		background: var(--w-danger);
	}

	.dm-row-text {
		display: flex;
		flex-direction: column;
		gap: 2px;
		min-width: 0;
	}
	.dm-row-top,
	.dm-row-bottom {
		display: flex;
		align-items: center;
		gap: 6px;
		min-width: 0;
	}
	.dm-row-name {
		display: flex;
		flex: 0 1 auto;
		align-items: center;
		min-width: 0;
		height: calc(20px * var(--w-fs));
		overflow: hidden;
		font: var(--w-t-label);
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.dm-row-pin {
		display: inline-grid;
		flex: none;
		place-items: center;
		color: var(--w-faint);
	}
	.dm-row-time {
		flex: none;
		margin-left: auto;
		color: var(--w-faint);
		font: var(--w-t-micro);
		font-variant-numeric: tabular-nums;
	}
	.dm-row-preview {
		flex: 1 1 auto;
		min-width: 0;
		overflow: hidden;
		color: var(--w-faint);
		font: var(--w-t-small);
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.dm-row-badge {
		flex: none;
	}

	/* Hover tray over the trailing slot: call, video, more. It takes no width. It runs the row's
	   full height on the row's own surface and stops a hairline short of the row's top and bottom,
	   so High Contrast's hover ring stays whole. */
	.dm-row-tray {
		position: absolute;
		top: var(--w-bw);
		bottom: var(--w-bw);
		right: 8px;
		display: flex;
		align-items: center;
		gap: 2px;
		padding-left: 8px;
		background: var(--dm-surface);
		opacity: 0;
		pointer-events: none;
		transition: opacity var(--w-dur-1) var(--w-ease);
	}
	.dm-row-shell:hover .dm-row-tray,
	.dm-row-shell:focus-within .dm-row-tray {
		opacity: 1;
		pointer-events: auto;
	}
	/* While the tray shows, the name and the last message end in an ellipsis at its left edge
	   (never sliced glyphs under it); the time and the badge it covers step out. Nothing moves:
	   the text only stops earlier. The tray is 30px per button + 6px (8px lead, 28px keys, 2px
	   gaps); the text column already ends 12px in and the tray 8px in. Touch has no tray. */
	@media not all and (pointer: coarse) {
		.dm-row-shell:is(:hover, :focus-within) .dm-row-text {
			padding-inline-end: calc(var(--dm-tray-n, 3) * 30px + 2px);
		}
		.dm-row-shell:is(:hover, :focus-within) :is(.dm-row-time, .dm-row-badge) {
			display: none;
		}
	}

	.dm-tab :global(.dm-empty) {
		padding: 32px 20px;
	}

	@media (pointer: coarse) {
		.dm-row {
			min-height: 56px;
		}
		/* Touch: a long press opens the conversation menu, so the hover tray stays away. */
		.dm-row-tray {
			display: none;
		}
		/* Row B keeps the frame's 40px geometry (the masthead rule stays at y = 96): its field and
		   icon buttons stay 32px, and each reaches 44px with an invisible target that runs from
		   the top of row B to 4px under its rule (the panel body clips anything above row B).
		   Offsets are from the padding box, inside the button's 1px edge. Buttons sit 12px apart,
		   so each keeps at least 44px of its own. */
		.dm-rowb {
			gap: 12px;
		}
		/* In an open conversation, the conversation's tools strip starts at the rule and paints
		   over that 4px reach; row B stacks above it (the strip has only padding there). Menus and
		   tooltips are portaled, so this layer caps nothing. */
		.dm-active-head {
			position: relative;
			z-index: 1;
			gap: 12px;
			padding-left: 18px;
		}
		.dm-find,
		.dm-rowb :global(.w-ibtn) {
			position: relative;
			height: 32px;
			/* The kit's 44px floor for touch fields would push the edge out of the band, where it is cut. */
			min-height: 0;
		}
		.dm-rowb :global(.w-ibtn) {
			width: 32px;
		}
		.dm-rowb :global(.w-ibtn)::before {
			content: '';
			position: absolute;
			top: calc(-1 * var(--w-bw));
			bottom: calc(-12px - var(--w-bw));
			left: calc(-6px - var(--w-bw));
			right: calc(-6px - var(--w-bw));
		}
		/* The field's extra reach is only the strip under it, so a tap in the text still places
		   the caret where it lands. */
		.dm-find::before {
			content: '';
			position: absolute;
			top: 100%;
			bottom: calc(-12px - var(--w-bw));
			left: calc(-1 * var(--w-bw));
			right: calc(-1 * var(--w-bw));
		}
		.dm-new-panel .dm-find {
			height: 44px;
		}
		.dm-new-panel .dm-find::before {
			content: none;
		}
		.dm-new-head {
			height: auto;
			min-height: 28px;
		}
		.dm-chip-clear::before {
			width: 44px;
			height: 44px;
		}
		.dm-new-user {
			min-height: 44px;
		}
	}

	@media (max-width: 768px) {
		:global(:root) .dm-find > input[type='search'] {
			font-size: max(16px, calc(14px * var(--w-fs)));
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.dm-row,
		.dm-row-tray,
		.dm-new-user {
			transition: none;
		}
	}
</style>
