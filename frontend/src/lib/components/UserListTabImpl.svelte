<script context="module" lang="ts">
	let peopleListCounter = 0;
	/** People lists on screen: a stacked re-render mounts the new list before the old one leaves. */
	let livePeopleLists = 0;
</script>

<script lang="ts">
	import { askText } from '$lib/ask';
	import { confirmAction, splitQuestion } from '$lib/confirm';
	import { _ } from '$lib/i18n';
	import './UserListTabImpl.css';
	import { get, type Readable } from 'svelte/store';
	import { onDestroy, onMount, tick } from 'svelte';
	import { users, serverMembers, currentUser, currentChannel, channels, createDM, joinChannel, socket, roleDefinitions, voiceChannelMembers, typingUsers } from '$lib/socket';
	import { staffPeerActions } from '$lib/staffPeerActions';
	import { attachUserBanListeners, bannedUserIds } from '$lib/presenceStore';
	import { showToast } from '$lib/toast';
	import { callRefusalKey, dmRefusalKey, isGuestAccount } from '$lib/guestAccount';
	import { askPaymentAccess, paymentAccessStore } from '$lib/payments/paymentAccessStore';
	import { listedMembers } from '$lib/guestMemberVisibility';
	import { layoutStore } from '$lib/layoutStore';
	import { activeRightTab, activeWorkspace, centerDmChannelId, centerPanelView, rightPanelMode, selectedDmChannelId } from '$lib/layoutStoreStates';
	import type { Channel, User } from '$lib/socket';
	import { resolveDmEntry } from '$lib/dmEntry';
	import ContextMenu, { type MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
	import UserPopout from '$lib/components/UserPopout.svelte';
	import ProfileName from '$lib/components/ProfileName.svelte';
	import ProfileMedia from '$lib/components/ProfileMedia.svelte';
	import ProfileDecoration from '$lib/components/ProfileDecoration.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Menu from '$lib/components/ui/Menu.svelte';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import { profileDecorationsVisible } from '$lib/profileAppearance';
	import { resolveUserDisplayColor } from '$lib/accessibility';
	import { displayEnhancementSettingsStore } from '$lib/displayEnhancements';
	import { rememberPeople } from '$lib/peopleTracker';
	import { getAuthToken } from '$lib/authSession';
	import { canFriendUser, friendshipRelation } from '$lib/friendshipRelation';
	import { acceptFriendship, dismissFriendship, friendships, removeFriendship, requestFriendship, startFriendshipSync } from '$lib/friendships';
	import { roleBadgeLabel } from '$lib/badges';
	import { inkFor } from '$lib/theme/identity';
	import {
		buildPeopleEntries,
		buildPeopleGroups,
		personAriaLabel,
		personDescription,
		personKey,
		personSubline,
		writingChannelFor,
		type PeopleGroup,
		type PeopleGrouping,
		type PeopleShow,
		type PeopleVoiceRoom,
		type PersonEntry,
		type PersonSubline
	} from './userPanelHelpers';
	import {
		MAX_LOCAL_NICKNAME_LENGTH,
		clearLocalNicknameForUser,
		getLocalNicknameForUser,
		getUserIdentityKey,
		localNicknamesStore,
		setLocalNicknameForUser
	} from '$lib/localNicknames';
	import {
		peopleScopeNoteKey,
		buildRolePriority,
		buildRoleLabelMap,
		getRoleLabel,
		isCurrentUserEntry,
		matchesSearch,
		buildUserMenuItems,
		callMenuPerson,
		queuePayment,
		requestLiveRoleChange,
		type BuildMenuContext
	} from './userListHelpers';
	import { askAdminRoleStepup, roleChangeErrorText } from '$lib/adminRoleStepupPrompt';
	import { mediaUrl } from '$lib/mediaUrl';
	import { setPanelFrameCount } from '$lib/workspacePanels';
	import type { Translate } from '$lib/i18n/translate';

	type PersonRow = {
		key: string;
		/** One person, whichever group they are in: the profile popout re-anchors by it. */
		personKey: string;
		user: User;
		name: string;
		initial: string;
		/** The stamp's identity disc (--disc/--on). Names stay --w-text: ink is the stamp's (§7.11). */
		ink: string;
		presence: PersonEntry['presence'];
		speaking: boolean;
		subline: PersonSubline | null;
		sublineId: string;
		/** Status message, bio or handle: the row's description, not part of its name. */
		description: string | null;
		roleWord: string | null;
		roleTitle: string | null;
		ariaLabel: string;
	};
	type GroupView = Omit<PeopleGroup, 'entries'> & { headingId: string; rows: PersonRow[] };

	const listId = `people-${++peopleListCounter}`;
	const SHOW_LABELS: Record<PeopleShow, string> = { all: 'panels.everyone', here: 'panels.here_now', away: 'panels.away', offline: 'panels.offline' };
	const ROLE_TITLES: Record<string, string> = {
		Owner: 'ulist.role_title_owner',
		Admin: 'ulist.role_title_admin',
		Mod: 'ulist.role_title_mod',
		Bot: 'ulist.role_title_bot'
	};
	const MENU_ICONS: Record<string, IconName> = {
		'track-status': 'bell',
		'nickname-set': 'pencil',
		'nickname-clear': 'pencil',
		'reset-member': 'shield',
		'ban-user': 'shield',
		'send-away': 'shield',
		'unban-user': 'shield'
	};

	let contextMenuUser: User | null = null;
	let contextMenuAnchor: HTMLElement | null = null;
	let contextMenuPosition = { x: 0, y: 0 };
	let showContextMenu = false;
	let profileUser: User | null = null;
	let profileAnchor: HTMLElement | null = null;
	let showProfile = false;
	let listRoot: HTMLElement | null = null;
	let friendActionBusy = false;
	let friendSearchQuery = '';
	let peopleShow: PeopleShow = 'all';
	let peopleGrouping: PeopleGrouping = 'place';
	let offlineSectionExpanded = false;

	function dismissOnNavigationChange<T>(store: Readable<T>): () => void {
		let seenInitial = false;
		let previous: T;
		return store.subscribe((next) => {
			if (seenInitial && next !== previous) closePeopleOverlays();
			previous = next;
			seenInitial = true;
		});
	}

	onMount(() => {
		const stopFriendshipSync = startFriendshipSync();
		const stopNavigation = [
			dismissOnNavigationChange(centerDmChannelId),
			dismissOnNavigationChange(selectedDmChannelId),
			dismissOnNavigationChange(currentChannel),
			dismissOnNavigationChange(centerPanelView),
			dismissOnNavigationChange(activeRightTab),
			dismissOnNavigationChange(rightPanelMode),
			dismissOnNavigationChange(activeWorkspace)
		];
		return () => {
			for (const stop of stopNavigation) stop();
			stopFriendshipSync();
		};
	});

	$: rolePriority = buildRolePriority($roleDefinitions);
	$: roleLabelMap = buildRoleLabelMap($roleDefinitions);
	// BetterFriendList add-on: search, show and group controls in row B.
	$: isEnhanced = $displayEnhancementSettingsStore.betterFriendListEnabled;
	$: localNickEnabled = $displayEnhancementSettingsStore.localNicknamesEnabled;

	function getLocalNickname(user: User, nicks = $localNicknamesStore, nickOn = localNickEnabled): string {
		if (!nickOn) return '';
		const key = getUserIdentityKey(user);
		return key ? nicks[key] || '' : '';
	}

	function getDisplayName(user: User, nicks = $localNicknamesStore, nickOn = localNickEnabled): string {
		return getLocalNickname(user, nicks, nickOn) || user.username;
	}

	/** The person's identity color for the stamp (role color when the setting asks for it), never a CSS variable. */
	function getDisplayColor(user: User): string {
		const color = resolveUserDisplayColor(user.roleColor, user.color);
		return color.startsWith('var(') ? '' : color;
	}

	function roleWordFor(user: User): string | null {
		if (user.isBot) return 'Bot';
		return roleBadgeLabel(user);
	}

	function initialOf(name: string): string {
		const first = Array.from(name.trim())[0];
		return first ? first.toLocaleUpperCase() : '?';
	}

	async function promptSetContextLocalNickname(): Promise<void> {
		const target = contextMenuUser;
		if (!target) return;
		closeContextMenu();
		const draft = await askText({
			title: $_('ulist.prompt_nickname'), label: $_('ask.name'),
			value: getLocalNicknameForUser(target) || target.username, maxLength: MAX_LOCAL_NICKNAME_LENGTH, allowEmpty: true,
			confirm: $_('common.save'), cancel: $_('common.cancel')
		});
		if (draft !== null) setLocalNicknameForUser(target, draft);
	}

	function clearContextLocalNickname(): void {
		if (!contextMenuUser) return;
		clearLocalNicknameForUser(contextMenuUser);
		closeContextMenu();
	}

	$: scopeNoteKey = peopleScopeNoteKey($currentUser);
	$: rememberPeople($users);
	$: rememberPeople($serverMembers);

	// Everyone connected (the viewer always counts as here) and every member of the community.
	$: onlinePeople = $currentUser ? [$currentUser, ...$users] : $users;
	$: voiceRooms = $channels
		.filter((channel) => channel.type === 'voice')
		.map((channel): PeopleVoiceRoom => ({ id: channel.id, name: channel.name, members: $voiceChannelMembers[channel.id] || [] }));
	$: peopleCount = buildPeopleEntries({ online: onlinePeople, members: listedMembers($serverMembers), self: $currentUser, rooms: [] }).length;
	// The frame's title row shows how many people the community has (row A: "People 8").
	$: setPanelFrameCount('users', peopleCount);
	livePeopleLists += 1;
	onDestroy(() => {
		livePeopleLists -= 1;
		if (livePeopleLists === 0) setPanelFrameCount('users', null);
	});

	// Every input the rows read is named in this statement, so Svelte re-derives the rows when any
	// of them changes (helpers called from the template would not track stores read inside them).
	$: peopleGroups = buildPeopleGroups({
		online: onlinePeople,
		members: listedMembers($serverMembers),
		self: $currentUser,
		rooms: voiceRooms,
		show: isEnhanced ? peopleShow : 'all',
		grouping: isEnhanced ? peopleGrouping : 'place',
		matches: (user) => matchesSearch(user, friendSearchQuery, isEnhanced, (candidate) => (localNickEnabled ? $localNicknamesStore[getUserIdentityKey(candidate) || ''] || candidate.username : candidate.username)),
		displayName: getDisplayName,
		rolePriority,
		roleLabel: (role) => getRoleLabel(role, roleLabelMap)
	});
	$: groupViews = buildGroupViews(peopleGroups, $inkFor, $typingUsers, $channels, $currentChannel, $_, $localNicknamesStore, localNickEnabled);
	// A search or the Offline filter shows the offline people whatever the toggle says; the header
	// is then a plain heading, since there is nothing to fold.
	$: offlineForced = (isEnhanced && peopleShow === 'offline') || friendSearchQuery.trim() !== '';
	$: offlineOpen = offlineSectionExpanded || offlineForced;
	$: filterApplied = isEnhanced && peopleShow !== 'all';

	function buildGroupViews(
		groups: PeopleGroup[],
		ink: (color: string | null | undefined) => string,
		typing: Record<string, string[]>,
		channelList: Channel[],
		currentChannelId: string | null,
		t: Translate,
		_nicknames: unknown,
		_nicknamesOn: boolean
	): GroupView[] {
		return groups.map(({ entries, ...group }) => {
			const headingId = `${listId}-${domSafe(group.id)}`;
			return {
				...group,
				headingId,
				rows: entries.map((entry) => {
					const name = getDisplayName(entry.user);
					const key = personKey(entry.user);
					const writing = entry.isSelf ? null : writingChannelFor(entry.user, typing, channelList, currentChannelId);
					const subline = personSubline(entry, writing);
					const roleWord = roleWordFor(entry.user);
					return {
						key: `${group.id}:${key}`,
						personKey: key,
						user: entry.user,
						name,
						initial: initialOf(name),
						ink: ink(getDisplayColor(entry.user)),
						presence: entry.presence,
						speaking: entry.voice === 'speaking',
						subline,
						sublineId: `${headingId}-${domSafe(key)}-sub`,
						description: personDescription(subline),
						roleWord,
						roleTitle: roleWord ? (ROLE_TITLES[roleWord] ? t(ROLE_TITLES[roleWord]) : roleWord) : null,
						ariaLabel: personAriaLabel(name, entry, subline, roleWord)
					};
				})
			};
		});
	}

	function domSafe(value: string): string {
		return value.replace(/[^A-Za-z0-9_-]/g, '_');
	}

	function countWords(count: number, t: Translate): string {
		return t(count === 1 ? 'ulist.count_one' : 'ulist.count_other', { values: { count } });
	}

	function rowFor(key: string): HTMLElement | null {
		if (!listRoot) return null;
		for (const element of listRoot.querySelectorAll<HTMLElement>('[data-person-key]')) {
			if (element.dataset.personKey === key) return element;
		}
		return null;
	}

	// A row is rebuilt when its person moves to another group (Away → Here now, joining a room).
	// The open profile card follows them to the new row; with no row left it closes.
	$: if (groupViews && showProfile) void reanchorProfile();

	async function reanchorProfile(): Promise<void> {
		await tick();
		if (!showProfile || !profileUser || !profileAnchor || profileAnchor.isConnected) return;
		const next = rowFor(personKey(profileUser));
		if (next) profileAnchor = next;
		else closeProfile();
	}

	$: filterMenuItems = [
		{ id: 'k-show', type: 'kicker', label: $_('panels.show') },
		...(['all', 'here', 'away', 'offline'] as const).map((value) => ({
			id: `show:${value}`,
			label: $_(SHOW_LABELS[value]),
			role: 'menuitemradio' as const,
			checked: peopleShow === value
		})),
		{ id: 'k-group', type: 'kicker', label: $_('panels.group') },
		{ id: 'group:place', label: $_('panels.by_place'), role: 'menuitemradio', checked: peopleGrouping === 'place' },
		{ id: 'group:role', label: $_('panels.by_role'), role: 'menuitemradio', checked: peopleGrouping === 'role' },
		{ id: 'k-sort', type: 'kicker', label: $_('forum.sort') },
		{ id: 'sort:name', label: $_('panels.by_name'), role: 'menuitemradio', checked: true }
	] satisfies MenuEntry[];

	function handleFilterSelect(id: string): void {
		const [kind, value] = id.split(':');
		if (kind === 'show' && (value === 'all' || value === 'here' || value === 'away' || value === 'offline')) peopleShow = value;
		if (kind === 'group' && (value === 'place' || value === 'role')) peopleGrouping = value;
	}

	function clearSearch(): void {
		friendSearchQuery = '';
	}

	function openProfileFor(user: User, anchor: HTMLElement): void {
		closeContextMenu();
		if (showProfile && profileUser && profileAnchor === anchor && personKey(profileUser) === personKey(user)) {
			closeProfile();
			return;
		}
		profileUser = user;
		profileAnchor = anchor;
		showProfile = true;
	}

	// Whether this account may ask for money is asked for when somebody goes for the list, as at the paper
	// clip of a message field. An open menu keeps its rows: an answer that comes late counts from the next time.
	let offersPayment = false;
	function askAboutPayments(): void {
		if ($currentUser?.dbUserId && !isGuestAccount($currentUser) && !$paymentAccessStore.canCreate) void askPaymentAccess();
	}

	function openContextMenu(user: User, anchor: HTMLElement, x: number, y: number) {
		closeProfile();
		offersPayment = $paymentAccessStore.canCreate;
		askAboutPayments();
		contextMenuUser = user;
		contextMenuAnchor = anchor;
		contextMenuPosition = { x, y };
		showContextMenu = true;
	}

	function handleRightClick(event: MouseEvent, user: User) {
		event.preventDefault();
		event.stopPropagation();
		openContextMenu(user, event.currentTarget as HTMLElement, event.clientX, event.clientY);
	}

	function handleMoreClick(event: MouseEvent, user: User) {
		event.stopPropagation();
		const anchor = event.currentTarget as HTMLElement;
		const rect = anchor.getBoundingClientRect();
		openContextMenu(user, anchor, rect.right, rect.bottom);
	}

	function closeContextMenu() {
		showContextMenu = false;
		contextMenuUser = null;
		contextMenuAnchor = null;
	}

	function closeProfile() {
		showProfile = false;
		profileUser = null;
		profileAnchor = null;
	}

	function closePeopleOverlays() {
		closeContextMenu();
		closeProfile();
	}

	function handleContextProfile() {
		const target = contextMenuUser;
		const anchor = contextMenuAnchor;
		closeContextMenu();
		if (!target || !anchor) return;
		// The selected menu item is outside the profile card. Open after its
		// click has bubbled, or the card's outside-click listener closes it.
		setTimeout(() => {
			const row = anchor.isConnected ? anchor : rowFor(personKey(target));
			if (!row) return;
			profileUser = target;
			profileAnchor = row;
			showProfile = true;
		}, 0);
	}

	async function handleContextFriendAction() {
		const target = contextMenuUser;
		const relation = friendshipRelation($friendships, target?.dbUserId);
		closeContextMenu();
		if (!target || !canFriendUser(target) || !$currentUser?.dbUserId || !$friendships.ready || friendActionBusy) return;
		friendActionBusy = true;
		try {
			if (relation.kind === 'friend') {
				if (!(await confirmAction({ ...splitQuestion($_('ulist.confirm_remove_friend', { values: { name: target.username } })), confirm: $_('ask.remove'), cancel: $_('common.cancel'), danger: true }))) return;
				await removeFriendship(target.dbUserId!);
				showToast($_('ulist.toast_removed', { values: { name: target.username } }), 'info');
			} else if (relation.kind === 'incoming') {
				await acceptFriendship(relation.request.id);
				showToast($_('ulist.toast_now_friends', { values: { name: target.username } }), 'info');
			} else if (relation.kind === 'outgoing') {
				await dismissFriendship(relation.request.id);
				showToast($_('ulist.toast_cancelled', { values: { name: target.username } }), 'info');
			} else {
				await requestFriendship(target.dbUserId!);
				showToast($_('ulist.toast_request_sent', { values: { name: target.username } }), 'info');
			}
		} catch (error) {
			console.warn('[People] Changing a friendship failed:', error);
			showToast($_('ulist.err_friendship'), 'error');
		} finally {
			friendActionBusy = false;
		}
	}

	function handleContextMessage() {
		if (!contextMenuUser) return;
		if (isCurrentUserEntry(contextMenuUser, $currentUser)) {
			layoutStore.openNotes();
			closeContextMenu();
			return;
		}
		void openDirectConversationWithUser(contextMenuUser);
		closeContextMenu();
	}

	/** True when the conversation is open. A refusal is said here. */
	async function openDirectConversationWithUser(user: User): Promise<boolean> {
		const self = get(currentUser);
		if (!self || isCurrentUserEntry(user, $currentUser)) return false;

		const result = await resolveDmEntry({
			channels: get(channels),
			target: user,
			createDm: createDM
		});
		if (result.ok === false) {
			// Plain words; the server's own text goes to the log, never the screen.
			console.warn('[People] Could not start a conversation:', result.error);
			showToast($_(dmRefusalKey(result.error) ?? 'dm_hub.pending_failed'), 'error');
			return false;
		}

		// The shell brings the chat in front of whatever workspace is on the stage.
		window.dispatchEvent(new CustomEvent('wabi:navigate', {
			detail: { view: 'dm', channelId: result.channelId, otherUser: user, preserveRightPanel: !$layoutStore.isMobile }
		}));
		return true;
	}

	async function handleContextRequestPayment(): Promise<void> {
		const target = contextMenuUser;
		closeContextMenu();
		if (!target?.dbUserId) return;
		// Only once their conversation is open: a request kept from a refused start would come up in another one.
		if (await openDirectConversationWithUser(target)) queuePayment(target);
	}

	async function callContextUser(withVideo: boolean): Promise<void> {
		try {
			await callMenuPerson(() => contextMenuUser, closeContextMenu, $socket, $currentUser, withVideo);
		} catch (error) {
			// Every other failure was already said by startCall itself.
			console.warn(`[Call] ${withVideo ? 'video' : 'voice'} call from People failed to start:`, error);
			const refused = callRefusalKey(error);
			if (refused) showToast($_(refused), 'error');
		}
	}

	async function handleAssignContextRole(roleName: string) {
		const target = contextMenuUser;
		if (!target?.dbUserId) return;
		closeContextMenu();
		try {
			// Making an administrator asks for the owner's password first (question 11).
			const stepup = await askAdminRoleStepup(roleName, target.username);
			if (!stepup) return;
			await requestLiveRoleChange($socket, target.dbUserId, roleName, { stepupToken: stepup.stepupToken });
			showToast($_('ulist.toast_role', { values: { name: target.username } }), 'info');
		} catch (error) {
			showToast(roleChangeErrorText(error, $_('ulist.err_role')), 'error');
		}
	}

	function handleRemoveContextRole() {
		void handleAssignContextRole('member');
	}

	function handleResetContextUserToMember() {
		void handleAssignContextRole('member');
	}

	// Keep the client-side ban mirror fed by `user-banned`/`user-unbanned`
	// broadcasts while this list is alive (idempotent per socket).
	$: if ($socket) {
		try { attachUserBanListeners($socket); } catch { /* best-effort */ }
	}

	async function handleBanContextUser() {
		const target = contextMenuUser;
		if (!target?.dbUserId) return;
		closeContextMenu();
		if (!(await confirmAction({ ...splitQuestion($_('ulist.confirm_ban', { values: { name: target.username } })), confirm: $_('ask.ban'), cancel: $_('common.cancel'), danger: true }))) return;
		try {
			const { banUser } = await import('$lib/presenceStore');
			await banUser(target.dbUserId);
			showToast($_('ulist.toast_banned', { values: { name: target.username } }), 'info');
		} catch (error) {
			console.warn('[People] Banning failed:', error);
			showToast($_('ulist.err_ban'), 'error');
		}
	}

	async function handleSendAwayContextUser() {
		const target = contextMenuUser;
		if (!target?.dbUserId) return;
		closeContextMenu();
		try {
			const { sendGuestAway } = await import('$lib/guestVisit');
			if (await sendGuestAway(target)) showToast($_('send_away.done', { values: { name: target.username } }), 'info');
		} catch (error) {
			console.warn('[People] Sending a guest away failed:', error);
			showToast($_('send_away.failed'), 'error');
		}
	}

	async function handleUnbanContextUser() {
		const target = contextMenuUser;
		if (!target?.dbUserId) return;
		closeContextMenu();
		try {
			const { unbanUser } = await import('$lib/presenceStore');
			await unbanUser(target.dbUserId);
			showToast($_('ulist.toast_unbanned', { values: { name: target.username } }), 'info');
		} catch (error) {
			console.warn('[People] Unbanning failed:', error);
			showToast($_('ulist.err_unban'), 'error');
		}
	}

	// Keep every menu input visible to Svelte's dependency tracking. Building
	// this through a zero-argument helper left the menu empty after right-click.
	$: rawMenuItems = buildUserMenuItems({
		contextMenuUser,
		currentUser: $currentUser,
		friendRelation: friendshipRelation($friendships, contextMenuUser?.dbUserId),
		friendsAvailable: Boolean($currentUser?.dbUserId && getAuthToken()),
		friendsReady: $friendships.ready,
		friendActionBusy,
		rolePriority,
		localNicknamesEnabled: localNickEnabled,
		hasLocalNickname: Boolean(contextMenuUser && getLocalNickname(contextMenuUser, $localNicknamesStore, localNickEnabled)),
		socket: $socket,
		bannedUserIds: $bannedUserIds,
		paymentsWork: offersPayment,
		roleDefinitions: $roleDefinitions,
		adminsOnAdmins: $staffPeerActions.adminsOnAdmins
	} satisfies BuildMenuContext);
	$: userMenuItems = rawMenuItems.map(({ labelValues, ...item }): MenuEntry => {
		const handlers: Record<string, () => void> = {
			profile: handleContextProfile,
			message: handleContextMessage,
			'friend-action': handleContextFriendAction,
			'request-payment': handleContextRequestPayment,
			voice: () => void callContextUser(false),
			video: () => void callContextUser(true),
			'nickname-set': promptSetContextLocalNickname,
			'nickname-clear': clearContextLocalNickname,
			'reset-member': handleResetContextUserToMember,
			'ban-user': handleBanContextUser,
			'send-away': handleSendAwayContextUser,
			'unban-user': handleUnbanContextUser
		};
		const isRoleRow = item.id.startsWith('make-role:') || item.id.startsWith('remove-role:');
		// Moderation rows wear the seal glyph (spec §7.4); role names stay exactly as written.
		const moderation = isRoleRow || item.id === 'reset-member' || item.id === 'ban-user' || item.id === 'send-away' || item.id === 'unban-user';
		const entry: MenuEntry = {
			...item,
			label: item.label ? $_(item.label, { values: labelValues }) : undefined,
			icon: isRoleRow ? 'shield' : MENU_ICONS[item.id] ?? item.icon,
			seal: moderation || undefined,
			keepCase: isRoleRow || undefined
		};
		if (handlers[item.id]) return { ...entry, onSelect: handlers[item.id] };
		// Live role entries from the role catalog (`make-role:<id>` grants,
		// `remove-role:<id>` reverts to member).
		if (item.id.startsWith('make-role:')) {
			const roleName = item.id.slice('make-role:'.length);
			return { ...entry, onSelect: () => handleAssignContextRole(roleName) };
		}
		if (item.id.startsWith('remove-role:')) {
			return { ...entry, onSelect: () => handleRemoveContextRole() };
		}
		return entry;
	});

	$: profileKey = showProfile && profileUser ? personKey(profileUser) : null;
</script>

<!-- svelte-ignore a11y_no_static_element_interactions (nothing to press: it only asks ahead, for the menu of a person) -->
<div class="user-list-tab" bind:this={listRoot} on:pointerenter={askAboutPayments} on:focusin={askAboutPayments}>
	{#if isEnhanced}
		<div class="people-rowb">
			<label class="w-field w-field--chrome people-find">
				<Icon name="search" size={16} />
				<input
					type="search"
					bind:value={friendSearchQuery}
					placeholder={$_('panels.search_people')}
					aria-label={$_('panels.search_people')}
					autocomplete="off"
					spellcheck="false"
				/>
			</label>
			<Menu
				items={filterMenuItems}
				label={$_('ulist.show_group')}
				triggerLabel={filterApplied ? $_('ulist.trigger_showing', { values: { mode: $_(SHOW_LABELS[peopleShow]).toLowerCase() } }) : $_('ulist.trigger_filter')}
				class={filterApplied ? 'w-ibtn w-ibtn--edge w-ibtn--dot people-filter' : 'w-ibtn w-ibtn--edge people-filter'}
				align="end"
				heading={$_('places.people')}
				onselect={handleFilterSelect}
			>
				<Icon name="sliders" />
			</Menu>
		</div>
		{#if filterApplied}
			<div class="people-chips">
				<span class="w-tag people-chip">
					{$_('ulist.chip_only', { values: { label: $_(SHOW_LABELS[peopleShow]) } })}
					<button type="button" class="people-chip-clear" aria-label={$_('ulist.show_everyone')} on:click={() => (peopleShow = 'all')}>
						<Icon name="x" size={12} />
					</button>
				</span>
			</div>
		{/if}
	{:else}
		<!-- Row B without the BetterFriendList add-on: one line about the panel, so the masthead rule
		     still runs under it at y = 96 (the frame leaves row B to this panel). -->
		<div class="people-rowb">
			<p class="w-panel__desc">{$_('ulist.people_desc_default')}</p>
		</div>
	{/if}

	<div class="people-body">
		{#if scopeNoteKey}<p class="people-scope">{$_(scopeNoteKey)}</p>{/if}
		{#each groupViews as group (group.id)}
			<div class="people-group" role="group" aria-labelledby={group.headingId}>
				{#if group.kind === 'offline' && !offlineForced}
					<h3 class="people-head">
						<button
							type="button"
							class="people-head-toggle"
							aria-expanded={offlineOpen}
							aria-controls={`${group.headingId}-rows`}
							on:click={() => (offlineSectionExpanded = !offlineSectionExpanded)}
						>
							<span class="w-kicker" id={group.headingId}>{group.label}</span>
							<span class="people-rule" aria-hidden="true"></span>
							<span class="w-count" aria-hidden="true">{group.rows.length}</span>
							<span class="sr-only">{countWords(group.rows.length, $_)}</span>
							<Icon name={offlineOpen ? 'chevUp' : 'chevDown'} size={14} />
						</button>
					</h3>
				{:else}
					<h3 class="people-head">
						<span class="w-kicker" id={group.headingId}>{group.label}</span>
						<span class="people-rule" aria-hidden="true"></span>
						<span class="w-count" aria-hidden="true">{group.rows.length}</span>
						<span class="sr-only">{countWords(group.rows.length, $_)}</span>
					</h3>
				{/if}
				{#if group.kind !== 'offline' || offlineOpen}
					<div class="people-rows" id={`${group.headingId}-rows`}>
						{#each group.rows as row (row.key)}
							<div
								class="prow-shell"
								class:is-away={row.presence === 'away'}
								class:is-offline={row.presence === 'offline'}
								style={row.ink}
							>
								<button
									type="button"
									class="prow"
									data-member-row
									data-person-key={row.personKey}
									aria-label={row.ariaLabel}
									aria-describedby={row.description ? row.sublineId : undefined}
									aria-haspopup="dialog"
									aria-expanded={profileKey === row.personKey && profileAnchor !== null}
									on:click={(event) => openProfileFor(row.user, event.currentTarget)}
									on:contextmenu={(event) => handleRightClick(event, row.user)}
								>
									<span class="prow-av" class:is-speaking={row.speaking}>
										{#if row.user.profilePicture}
											<ProfileMedia src={mediaUrl(row.user.profilePicture)} decorative class="prow-pic" />
										{:else}
											<span class="prow-stamp" aria-hidden="true">{row.initial}</span>
										{/if}
										{#if row.user.overlayUrl && $profileDecorationsVisible}
											<ProfileDecoration user={row.user} class="avatar-overlay-badge" />
										{/if}
										<span class="prow-presence" data-presence={row.presence} aria-hidden="true"></span>
									</span>
									<span class="prow-text">
										<span class="prow-name"><ProfileName username={row.name} font={row.user.usernameFont} /></span>
										{#if row.subline}
											<span class="prow-sub" id={row.sublineId} class:is-handle={row.subline.tone === 'handle'} class:is-speaking={row.subline.tone === 'speaking'}>
												{#if row.subline.glyph}<Icon name={row.subline.glyph} size={12} />{/if}
												<span class="prow-sub-text">{row.subline.text}</span>
											</span>
										{/if}
									</span>
									{#if row.roleWord}
										<span class="w-role prow-role" title={row.roleTitle}>{row.roleWord === 'Bot' ? $_('ulist.role_bot') : row.roleWord}</span>
									{/if}
								</button>
								<button
									type="button"
									class="w-ibtn w-ibtn--sm prow-more"
									aria-label={$_('ulist.actions_for', { values: { name: row.name } })}
									aria-haspopup="menu"
									on:click={(event) => handleMoreClick(event, row.user)}
									on:contextmenu={(event) => handleRightClick(event, row.user)}
								>
									<Icon name="more" size={16} />
								</button>
							</div>
						{/each}
					</div>
				{/if}
			</div>
		{/each}

		{#if groupViews.length === 0}
			{#if friendSearchQuery.trim() || filterApplied}
				<EmptyState
					class="people-empty"
					as="p"
					icon="users"
					title={$_('ulist.empty_no_match')}
					text={friendSearchQuery.trim() ? $_('ulist.empty_try_other') : $_('ulist.empty_none_filter', { values: { label: $_(SHOW_LABELS[peopleShow]).toLowerCase() } })}
					action={friendSearchQuery.trim() ? $_('wiki.clear_search') : $_('ulist.show_everyone')}
					onaction={() => (friendSearchQuery.trim() ? clearSearch() : (peopleShow = 'all'))}
				/>
			{:else}
				<EmptyState
					class="people-empty"
					as="p"
					icon="users"
					title={$_('ulist.empty_no_people')}
					text={$_('ulist.empty_join')}
				/>
			{/if}
		{/if}
	</div>

	<ContextMenu
		open={showContextMenu && !!contextMenuUser}
		x={contextMenuPosition.x}
		y={contextMenuPosition.y}
		items={userMenuItems}
		ariaLabel={$_('ulist.member_actions')}
		headerLabel={contextMenuUser ? getDisplayName(contextMenuUser, $localNicknamesStore, localNickEnabled) : null}
		on:close={closeContextMenu}
	/>
	<UserPopout
		user={profileUser}
		bind:isOpen={showProfile}
		anchorElement={profileAnchor}
		isOwnProfile={Boolean(profileUser && isCurrentUserEntry(profileUser, $currentUser))}
		on:close={closeProfile}
	/>
</div>
