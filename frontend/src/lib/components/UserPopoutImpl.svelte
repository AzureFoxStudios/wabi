<script lang="ts">
	import { listedRoles, roleHolders, rolesHeldBy } from '$lib/serverRoles';
	import { createEventDispatcher } from 'svelte';
	import { showToast } from '$lib/toast';
	import { dmRefusalKey, isGuestAccount } from '$lib/guestAccount';
	import { handleLabel, knownHandle, loadHandle, userHandles } from '$lib/userHandles';
	async function copyHandle() {
		try { await navigator.clipboard.writeText(handleLabel(liveUser, $userHandles)); showToast($_('upop.handle_copied'), 'info', 1200); }
		catch { showToast($_('upop.handle_copy_failed'), 'error', 3000); }
	}
	import {
		channels,
		createDM,
		currentUser,
		dmPanelSignal,
		roleDefinitions,
		serverMembers,
		socket,
		users,
		type User
	} from '$lib/socket';
	import { startCall } from '$lib/calling';
	import { startScreenShare } from '$lib/calling';
	import { browser } from '$app/environment';
	import { portal } from '$lib/actions/portal';
	import { openProfilePanel } from '$lib/profilePanelNavigation';
	import { profileIdentity, sameProfileIdentity } from '$lib/profilePanelController';
	import { activeServerUrl } from '$lib/serverUrl';
	import { get } from 'svelte/store';
	import { profileDecorationsVisible } from '$lib/profileAppearance';
	import ProfileName from '$lib/components/ProfileName.svelte';
	import ProfileMedia from '$lib/components/ProfileMedia.svelte';
	import ProfileDecoration from '$lib/components/ProfileDecoration.svelte';
	import { onMount, onDestroy, tick } from 'svelte';
	import { _ } from '$lib/i18n';
	import UserPopoutActions from './UserPopoutActions.svelte';
	import MemberTimeoutCard from './MemberTimeoutCard.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { confirmAction } from '$lib/confirm';
	import { identityStyle, inkFor } from '$lib/theme/identity';
	import { currentTheme } from '$lib/theme/themeStore';
	import { stageComposerHandoff } from '$lib/composerHandoff';
	import { removeProfilePage } from '$lib/profilePage/client';
	import { readHint } from '$lib/profilePage/model';
	import { dress, PAPER, wearAttributes, wearStyle, wornTheme } from '$lib/profilePage/wear';
	import { voiceModeratorOutranks } from '$lib/voiceModerationRank';
	import '../../styles/components/profile-wear.css';
	import { rolesOfferedTo } from '$lib/adminRankAffordances';
	import { roleBadgeLabel } from '$lib/badges';
	import { resolveUserDisplayColor } from '$lib/accessibility';
	import { memberSince, noteProblemCopy, presenceLabelKey, presenceOf, stampInitial, statusNow, type NoteProblemKind } from './userPopoutModel';
	import RoleBadge from '$lib/components/RoleBadge.svelte';
	import { requestLiveRoleChange, selectAssignableRoles } from './userListHelpers';
	import { askAdminRoleStepup, roleChangeErrorText } from '$lib/adminRoleStepupPrompt';
	import { staffPeerActions, peerAdminsAllowed } from '$lib/staffPeerActions';
	import { attachUserBanListeners, bannedUserIds } from '$lib/presenceStore';
	import { mediaUrl } from '$lib/mediaUrl';
	import { resolveDmEntry } from '$lib/dmEntry';
	import { displayEnhancementSettingsStore } from '$lib/displayEnhancements';
	import {
		MAX_USER_NOTE_LENGTH,
		forgetUserNoteDraft, getUserNoteDraft, retainUserNoteDraft, hasLegacyUserNotes, stableUserNoteSubject,
		getUserNote,
		setUserNote
	} from '$lib/userNotes';
	import { notebookOwner } from '$lib/notes/scope';
	import type { NotebookOwner } from '$lib/notes/types';
	import { pageTop } from '$lib/pageTop';
	import {
		MAX_LOCAL_NICKNAME_LENGTH,
		clearLocalNicknameForUser,
		getLocalNicknameForUser,
		getUserIdentityKey,
		localNicknamesStore,
		setLocalNicknameForUser
	} from '$lib/localNicknames';

	export let user: User | null = null;
	export let isOpen = false;
	export let anchorElement: HTMLElement | null = null;
	export let isOwnProfile = false;
	export let surface: 'popout' | 'panel' = 'popout';
	/** Open as the full profile, and with the page's tools out. */
	export let startExpanded = false;
	export let startEditing = false;

	const dispatch = createEventDispatcher();

	let popoutElement: HTMLElement;
	let position = { top: 0, left: 0 };
	let userNote = '';
	let userNoteDraft = '';
	/** What the quiet line under the note says; '' says nothing. */
	let userNoteStatus = '';
	/** A save or load that failed ('' when none); the notice's words depend on whether a draft exists. */
	let noteProblem: NoteProblemKind | '' = '';
	let lastLoadedUserId = '';
	let noteOwner: NotebookOwner | null = null;
	let noteSubject = '';
	let noteRevision = 0;
	let noteBusy = false;
	let noteReady = false;
	let noteLoad = 0;
	let legacyNotesFound = false;
	let profileExpanded = startExpanded;
	let retired = false;
	$: completeProfile = profileExpanded || surface === 'panel';
	$: noteDraftSurface = surface === 'panel' ? 'panel' : 'profile';
	type ConnectionRow = { label: string; value: string; url?: string };
	const fallbackRoleLabels: Record<string, string> = {
		owner: 'upop.role_owner',
		admin: 'upop.role_admin',
		mod: 'upop.role_mod',
		member: 'upop.role_member',
		guest: 'upop.role_guest'
	};

	$: roleLabelMap = (() => {
		const labels: Record<string, string> = Object.fromEntries(Object.entries(fallbackRoleLabels).map(([role, key]) => [role, $_(key)]));
		for (const role of $roleDefinitions) {
			labels[role.roleName] = role.displayName;
		}
		return labels;
	})();

	function extractBioLinks(rawBio?: string): ConnectionRow[] {
		if (!rawBio) return [];
		const matches = rawBio.match(/https?:\/\/[^\s)]+/gi) || [];
		const deduped: string[] = [];
		for (const match of matches) {
			if (!deduped.includes(match)) deduped.push(match);
		}
		return deduped.slice(0, 4).map((link) => {
			let host = link;
			try {
				host = new URL(link).hostname.replace(/^www\./, '');
			} catch {
				// no-op
			}
			return {
				label: host,
				value: link,
				url: link
			};
		});
	}


	$: connectionRows =
		liveUser && $displayEnhancementSettingsStore.showConnectionsEnabled
			? extractBioLinks(liveUser.bio)
			: [];
	$: localNickname = (() => {
		if (!user || !$displayEnhancementSettingsStore.localNicknamesEnabled) return '';
		const identityKey = getUserIdentityKey(user);
		return identityKey ? $localNicknamesStore[identityKey] || '' : '';
	})();
	$: popoutDisplayName = localNickname || liveUser?.username || user?.username || '';
	$: popoutTopRoleName = getUserTopRoleName(liveUser ?? undefined);
	// Live-sync status/avatar: the `user` prop is captured at click time and
	// goes stale when presence changes. Resolve the freshest roster entry by
	// id so the dot and label track the real status.
	$: liveUser =
		(user && sameProfileIdentity($currentUser, user) ? $currentUser : null) ||
		(user && $users.find((candidate) => sameProfileIdentity(candidate, user))) ||
		(user && $serverMembers.find((candidate) => sameProfileIdentity(candidate, user))) || user || null;
	$: if (isOpen && liveUser) void loadHandle(liveUser);
	$: presence = presenceOf(statusNow(liveUser, $currentUser, $users));
	$: presenceWord = $_(presenceLabelKey(presence));
	/** Identity ink for the stamp and the name (§5.5); a CSS-variable color inherits the text color. */
	$: identityColor = (() => {
		const color = resolveUserDisplayColor(liveUser?.roleColor, liveUser?.color);
		return color && !color.startsWith('var(') ? color : '';
	})();
	// ---- the page somebody made, and the theme their profile wears ----
	let PageView: typeof import('./profile/ProfilePage.svelte').default | null = null;
	let pageView: { edit: () => void } | null = null;
	let pageLook = '', pageEditing = false, pageDirty = false;
	/** "Show plainly", for as long as this profile is open. High Contrast is a choice about reading, so it starts there. */
	let plain = get(currentTheme).id === 'high-contrast';
	$: pageHint = readHint(liveUser?.profilePage);
	$: paged = isOpen && completeProfile && PageView !== null && Boolean(liveUser);
	// The page went with its draft; nothing of it may outlive it here.
	$: if (!paged) { pageLook = ''; pageEditing = false; pageDirty = false; }
	$: worn = $profileDecorationsVisible && !plain ? wornTheme(paged ? pageLook : pageHint?.look) : null;
	$: dress(worn);
	$: if (browser && isOpen && completeProfile && !PageView) void import('./profile/ProfilePage.svelte')
		.then((module) => (PageView = module.default), (error) => console.warn('[profile] the page view did not load', error));
	$: canHavePage = isOwnProfile && Boolean(liveUser?.dbUserId) && !isGuestAccount(liveUser);
	$: canRemovePage = !isOwnProfile && Boolean(pageHint && liveUser?.dbUserId) && voiceModeratorOutranks($currentUser?.highestRole, liveUser?.highestRole);
	$: inkStyle = worn ? identityStyle(identityColor, worn) : $inkFor(identityColor);

	function editPage() {
		if (!profileExpanded) openFullProfile();
		pageView?.edit();
	}
	async function leavePage() {
		if (!(await confirmAction({ title: $_('ppage.discard_title'), body: $_('ppage.discard_body'), confirm: $_('ppage.discard'), danger: true }))) return;
		pageDirty = false;
		closePopout();
	}
	async function handleRemovePage() {
		const target = liveUser;
		if (!target?.dbUserId || !canRemovePage) return;
		if (!(await confirmAction({ title: $_('ppage.staff_remove_title', { values: { name: popoutDisplayName } }), body: $_('ppage.staff_remove_body'), confirm: $_('ppage.remove'), danger: true }))) return;
		try {
			await removeProfilePage(target.dbUserId);
			showToast($_('ppage.staff_removed'), 'info', 3000);
		} catch (error) {
			console.warn('[profile] page removal failed', error);
			showToast($_('ppage.staff_remove_failed'), 'error', 5000);
		}
	}
	/** Opens the chat with the question typed in; sending it stays with the person. */
	function askToPlay(game: string) {
		void openDM($_('ppage.ask_text', { values: { game } }));
	}
	$: roleWord = liveUser?.isBot ? $_('upop.role_bot') : roleBadgeLabel(liveUser);
	$: joinedLine = memberSince(liveUser?.joinedAt);
	const titleId = `profile-${Math.random().toString(36).slice(2, 8)}-name`;

	$: if (browser) {
		const subject = stableUserNoteSubject(user?.dbUserId);
		const owner = $notebookOwner.owner;
		const identity = JSON.stringify([owner?.scopeId, subject, isOpen, noteDraftSurface]);
		if (identity !== lastLoadedUserId || noteOwner !== owner) {
			lastLoadedUserId = identity;
			void loadUserNote(owner, subject);
			profileExpanded = startExpanded;
			plain = get(currentTheme).id === 'high-contrast';
		}
	}

	$: if (surface === 'popout' && isOpen && anchorElement) {
		// The popout node may not be laid out yet at this reactive tick —
		// measure AFTER paint so offsetHeight is real (a 0-height measure
		// fell back to 400 and clipped tall popouts off-screen).
		calculatePosition();
		void tick().then(() => calculatePosition());
	}

	// Expanding the profile (or any height change) must re-clamp the popout
	// into the viewport, otherwise the bottom runs off-screen again.
	$: if (surface === 'popout' && isOpen && profileExpanded) {
		void tick().then(() => calculatePosition());
	}

	/** Under 641px the popout spans the viewport with 8px margins (user-popout.css), so no inline left. */
	let narrowViewport = false;
	function handleViewportChange(): void {
		narrowViewport = browser && window.innerWidth <= 640;
		if (surface === 'popout' && isOpen) calculatePosition();
	}

	async function loadUserNote(owner: NotebookOwner | null, subject: string | null) {
		const ticket = ++noteLoad;
		noteOwner = owner; noteSubject = subject || ''; noteReady = false;
		userNote = ''; userNoteDraft = ''; noteRevision = 0; noteBusy = false; noteProblem = '';
		legacyNotesFound = hasLegacyUserNotes();
		if (!owner || !subject) {
			userNoteStatus = !subject ? '' : $notebookOwner.error ? $_('upop.notebook_unavailable') : $_('upop.notebook_opening');
			return;
		}
		const retained = getUserNoteDraft(owner, subject, noteDraftSurface);
		if (retained) {
			userNoteDraft = retained.text;
			noteRevision = retained.baseRevision;
			noteReady = true;
		}
		userNoteStatus = '';
		try {
			const saved = await getUserNote(owner, subject);
			if (ticket !== noteLoad || !owner.isCurrent()) return;
			const draft = getUserNoteDraft(owner, subject, noteDraftSurface);
			userNote = saved.text;
			userNoteDraft = draft?.text ?? saved.text;
			noteRevision = draft?.baseRevision ?? saved.revision;
			noteReady = true;
			userNoteStatus = draft && draft.text !== saved.text ? $_('upop.draft_restored') : '';
		} catch (error) {
			if (ticket !== noteLoad) return;
			console.warn('[profile] personal note load failed', error);
			noteProblem = 'load';
		}
	}

	function retainNoteDraft() {
		if (!noteOwner || !noteSubject || !noteReady) return;
		retainUserNoteDraft(noteOwner, noteSubject, { text: userNoteDraft, baseRevision: noteRevision }, noteDraftSurface);
		userNoteStatus = userNoteDraft === userNote ? '' : $_('upop.not_saved');
	}

	async function saveUserNoteDraft() {
		if (!noteOwner || !noteSubject || !noteReady || noteBusy || userNoteDraft === userNote) return;
		const owner = noteOwner, subject = noteSubject, ticket = noteLoad, text = userNoteDraft, revision = noteRevision, draftSurface = noteDraftSurface;
		retainNoteDraft(); noteBusy = true; noteProblem = ''; userNoteStatus = $_('payment_access_panel.saving');
		try {
			const saved = await setUserNote(owner, subject, text, revision);
			const retained = getUserNoteDraft(owner, subject, draftSurface);
			if (retained?.text === text && retained.baseRevision === revision) forgetUserNoteDraft(owner, subject, draftSurface);
			if (ticket !== noteLoad || !owner.isCurrent()) return;
			userNote = saved.text; noteRevision = saved.revision;
			userNoteStatus = saved.text ? $_('locality.saved_on_device') : $_('upop.note_cleared');
		} catch (error) {
			if (ticket !== noteLoad) return;
			console.warn('[profile] personal note save failed', error);
			userNoteStatus = '';
			noteProblem = 'save';
		} finally { if (ticket === noteLoad) noteBusy = false; }
	}

	// A load that failed with a draft kept here (noteReady) can still offer it; one with nothing kept cannot.
	$: noteProblemText = noteProblem ? noteProblemCopy(noteProblem, (noteProblem === 'save' || noteReady) && userNoteDraft !== '') : null;

	/** Enter saves (Shift Enter is a new line); Esc puts the saved text back. */
	function handleNoteKeydown(event: KeyboardEvent) {
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key === 'Enter' && !event.shiftKey) {
			event.preventDefault();
			void saveUserNoteDraft();
		} else if (event.key === 'Escape' && userNoteDraft !== userNote) {
			event.preventDefault();
			event.stopPropagation();
			userNoteDraft = userNote;
			if (noteOwner && noteSubject) forgetUserNoteDraft(noteOwner, noteSubject, noteDraftSurface);
			userNoteStatus = '';
		}
	}
	function downloadNoteDraft() {
		const url = URL.createObjectURL(new Blob([userNoteDraft], { type: 'text/plain;charset=utf-8' }));
		const link = document.createElement('a'); link.href = url; link.download = 'personal-note-draft.txt'; link.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
	function warnUnsavedNote(event: BeforeUnloadEvent) {
		if (noteReady && userNoteDraft !== userNote) { event.preventDefault(); event.returnValue = ''; }
	}
	function reloadSavedNote() {
		if (!noteOwner || !noteSubject || noteBusy) return;
		if (userNoteDraft !== userNote) downloadNoteDraft();
		forgetUserNoteDraft(noteOwner, noteSubject, noteDraftSurface);
		void loadUserNote(noteOwner, noteSubject);
	}

	// ---- nickname on this device: an inline field instead of window.prompt ----
	let nicknameEditing = false;
	let nicknameDraft = '';
	let nicknameInput: HTMLInputElement | null = null;

	function promptSetLocalNickname(): void {
		if (!browser || !user || !$displayEnhancementSettingsStore.localNicknamesEnabled) return;
		nicknameDraft = getLocalNicknameForUser(user) || user.username;
		nicknameEditing = true;
		void tick().then(() => {
			nicknameInput?.focus();
			nicknameInput?.select();
		});
	}

	function saveLocalNickname(): void {
		if (!user) return;
		setLocalNicknameForUser(user, nicknameDraft);
		nicknameEditing = false;
	}

	function handleNicknameKeydown(event: KeyboardEvent): void {
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key === 'Enter') {
			event.preventDefault();
			saveLocalNickname();
		} else if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			nicknameEditing = false;
		}
	}

	function clearLocalNickname(): void {
		if (!browser || !user) return;
		clearLocalNicknameForUser(user);
		nicknameEditing = false;
	}

	function calculatePosition() {
		if (!anchorElement) return;

		const rect = anchorElement.getBoundingClientRect();
		const popoutWidth = popoutElement?.offsetWidth || Math.min(360, window.innerWidth - 16);
		// Measure the real node after it renders — the fixed 400px guess let
		// tall popouts run past the viewport bottom with no way to scroll.
		const popoutHeight = popoutElement?.offsetHeight || 400;
		const padding = 8;

		// Default: position to the right of the anchor
		let left = rect.right + padding;
		let top = rect.top;

		// If it would overflow right, position to the left
		if (left + popoutWidth > window.innerWidth - padding) {
			left = rect.left - popoutWidth - padding;
		}

		// If it would overflow left, center it
		if (left < padding) {
			left = Math.max(padding, (window.innerWidth - popoutWidth) / 2);
		}

		// Vertical positioning - try to align with anchor, but keep in viewport
		top = Math.max(pageTop() + padding, Math.min(top, window.innerHeight - popoutHeight - padding));

		position = { top, left };
	}

	function closePopout() {
		if (pageDirty) { void leavePage(); return; }
		if (surface === 'panel' && profileExpanded) {
			profileExpanded = false;
			void tick().then(() => popoutElement?.querySelector<HTMLElement>('[data-profile-expand]')?.focus());
			return;
		}
		isOpen = false;
		dispatch('close');
		anchorElement?.focus();
	}

	function handleProfileKeydown(event: KeyboardEvent): void {
		if (event.key === 'Escape') { event.preventDefault(); closePopout(); return; }
		if (!profileExpanded || event.key !== 'Tab') return;
		const focusable = [...popoutElement.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]')].filter((node) => node.offsetParent !== null);
		const first = focusable[0], last = focusable[focusable.length - 1];
		if (!first) { event.preventDefault(); return; }
		if (event.shiftKey && (document.activeElement === first || document.activeElement === popoutElement)) { event.preventDefault(); last.focus(); }
		else if (!event.shiftKey && (document.activeElement === last || document.activeElement === popoutElement)) { event.preventDefault(); first.focus(); }
	}

	function handleClickOutside(event: MouseEvent) {
		if (surface === 'panel' || !isOpen || profileExpanded) return;
		// The username that opened the popout lives outside the popout node, so
		// the reopen click bubbles to document and would instantly close it on
		// every open after the first. Ignore clicks on the anchor (and anything
		// inside it) — the popout's own toggle manages those.
		if (anchorElement && anchorElement.contains(event.target as Node)) return;
		// The ⋯ menu, its phone sheet and the ban/remove confirms are portaled to <body>: a click
		// inside them belongs to the popout.
		if (event.target instanceof Element && event.target.closest('[role="menu"], .w-sheet, .w-scrim, .w-dialog')) return;
		if (popoutElement && !popoutElement.contains(event.target as Node)) {
			closePopout();
		}
	}

	function handleKeydown(event: KeyboardEvent) {
		if (surface === 'popout' && isOpen && !event.defaultPrevented && event.key === 'Escape') {
			closePopout();
		}
	}

	async function openDM(text = '') {
		if (!liveUser) return;
		const target = liveUser;
		const self = get(currentUser);
		if (!self || sameProfileIdentity(target, self)) return;
		const account = profileIdentity(self), server = get(activeServerUrl), identity = profileIdentity(target);

		const result = await resolveDmEntry({
			channels: get(channels),
			target,
			createDm: createDM
		});
		if (retired || !isOpen || account !== profileIdentity(get(currentUser)) || server !== get(activeServerUrl) || identity !== profileIdentity(user)) return;
		if (result.ok === false) {
			console.warn('[DM] Could not open conversation:', result.error);
			showToast($_(dmRefusalKey(result.error) ?? 'dm_hub.pending_failed'), 'error', 5000);
			closePopout();
			return;
		}

		// +page owns the signal and always joins the socket room before showing
		// the DM, keeping profile-popout behavior identical to the other entry paths.
		dmPanelSignal.set({ channelId: result.channelId, otherUser: target });
		if (text) {
			try { stageComposerHandoff(result.channelId, text, () => account === profileIdentity(get(currentUser)) && server === get(activeServerUrl)); }
			catch (error) { console.warn('[DM] The question was not put into the message field:', error); }
		}
		closePopout();
	}

	function openFullProfile() {
		profileExpanded = !profileExpanded;
		if (profileExpanded) void tick().then(() => {
			popoutElement?.focus({ preventScroll: true });
			const body = popoutElement?.querySelector('.popout-body');
			if (body) body.scrollTop = 0;
		});
	}

	function keepInProfilePanel() {
		if (!liveUser) return;
		if (noteOwner && noteSubject && noteReady && userNoteDraft !== userNote && !getUserNoteDraft(noteOwner, noteSubject, 'panel')) {
			retainUserNoteDraft(noteOwner, noteSubject, { text: userNoteDraft, baseRevision: noteRevision }, 'panel');
		}
		if (openProfilePanel(liveUser)) closePopout();
	}

	/** A timeout, a failed note or a picture that arrives makes the card taller: keep all of it on screen. */
	function keepOnScreen(node: HTMLElement) {
		if (typeof ResizeObserver === 'undefined') return;
		const size = new ResizeObserver(() => { if (surface === 'popout' && isOpen && !profileExpanded) calculatePosition(); });
		size.observe(node);
		return { destroy: () => size.disconnect() };
	}

	/** Keep one body/actions implementation in both the dock and modal. */
	function placeProfile(node: HTMLElement, detached: boolean) {
		const marker = document.createComment('profile surface');
		node.parentNode?.insertBefore(marker, node);
		function update(nextDetached: boolean) {
			if (nextDetached) document.body.appendChild(node);
			else marker.parentNode?.insertBefore(node, marker.nextSibling);
		}
		update(detached);
		return { update, destroy() { node.remove(); marker.remove(); } };
	}

	function openProfileSettings() {
		// Opening Settings owns the next focus. A dock-to-dialog return must not
		// schedule focus behind that modal after its focus action has mounted.
		if (surface === 'panel') profileExpanded = false;
		else closePopout();
		window.dispatchEvent(new CustomEvent('wabi:open-settings', { detail: { tab: 'profile' } }));
	}

	async function handleVoiceCall() {
		if (!user || !$socket || user.id === get(currentUser)?.id) return;
		try {
			await startCall($socket, getUserIdentityKey(user), false, { scope: 'dm', displayName: user.username });
			closePopout();
		} catch (error) {
			console.warn('[Call] Voice call failed to start:', error);
		}
	}

	async function handleVideoCall() {
		if (!user || !$socket || user.id === get(currentUser)?.id) return;
		try {
			await startCall($socket, getUserIdentityKey(user), true, { scope: 'dm', displayName: user.username });
			closePopout();
		} catch (error) {
			console.warn('[Call] Video call failed to start:', error);
		}
	}

	async function handleScreenShare() {
		if (!user || user.id === get(currentUser)?.id) return;
		try {
			await startScreenShare($socket);
			closePopout();
		} catch (error) {
			console.warn('[Call] Screen share failed to start:', error);
			showToast($_('upop.screen_failed'), 'error', 5000);
		}
	}

	// --- Moderation (role management) for owner/admin on other registered users ---
	$: canManageRoles = (() => {
		const self = $currentUser;
		if (!self || !user) return false;
		if (user.dbUserId == null) return false;
		if (isOwnProfile) return false;
		if ((self.highestRole !== 'owner' && self.highestRole !== 'admin')) return false;
		if (user.highestRole === 'owner') return false;
		// Staff powers need a strictly higher rank: only the owner acts on an admin. With the
		// owner's "Admins can act on other admins" switch on, another admin may change an admin's
		// role (never to admin; the options below leave Admin out), but not ban them.
		if (self.highestRole !== 'owner' && (user.highestRole === 'admin' || (user.roles || []).includes('admin'))) {
			return peerAdminsAllowed(self.highestRole, 'admin', $staffPeerActions.adminsOnAdmins);
		}
		return true;
	})();
	// Banning an admin and lifting an admin's ban stay the owner's, switch or not.
	$: canBanTarget = canManageRoles && ($currentUser?.highestRole === 'owner' || !(user?.highestRole === 'admin' || (user?.roles || []).includes('admin')));

	// Live role list for the moderation buttons: lore roles from the catalog
	// plus mod. Kept compact — the member list shows the full set.
	$: popoutAssignableRoles = canManageRoles
		? selectAssignableRoles($roleDefinitions).filter((role) => ($currentUser?.highestRole === 'owner' || role.roleName !== 'admin')
			&& rolesOfferedTo(liveUser ?? user, [role.roleName]).length > 0)
		: [];
	$: popoutRoles = popoutAssignableRoles.slice(0, 6);
	$: hiddenRoleCount = Math.max(0, popoutAssignableRoles.length - popoutRoles.length);

	let roleActionStatus = '';
	let banActionStatus = '';
	$: isTargetBanned = user?.dbUserId != null ? $bannedUserIds.has(user.dbUserId) : false;
	// Keep the client-side ban mirror fed by `user-banned`/`user-unbanned`
	// broadcasts while this popout is alive (idempotent per socket).
	$: if ($socket && browser) {
		try { attachUserBanListeners($socket); } catch { /* best-effort */ }
	}
	async function setUserRole(role: string) {
		if (!user?.dbUserId || !canManageRoles) return;
		const targetUserId = user.dbUserId;
		roleActionStatus = $_('payment_access_panel.saving');
		try {
			// Making an administrator asks for the owner's password first (question 11).
			const stepup = await askAdminRoleStepup(role, user.handle || user.username);
			if (!stepup) { roleActionStatus = ''; return; }
			await requestLiveRoleChange($socket, targetUserId, role, { stepupToken: stepup.stepupToken });
			roleActionStatus = $_('upop.role_saved');
			setTimeout(() => (roleActionStatus = ''), 2200);
		} catch (error) {
			console.warn('[profile] role change failed', error);
			roleActionStatus = role === 'admin' ? roleChangeErrorText(error, $_('upop.role_failed')) : $_('upop.role_failed');
		}
	}

	async function handleBanUser() {
		if (!user?.dbUserId || !canBanTarget || !browser) return;
		const handle = user.handle || user.username;
		const confirmed = await confirmAction({
			title: $_('upop.ban_title', { values: { handle } }),
			body: $_('upop.ban_body'),
			confirm: $_('upop.ban_confirm'),
			danger: true
		});
		if (!confirmed || !user?.dbUserId) return;
		banActionStatus = $_('upop.banning');
		try {
			const { banUser } = await import('$lib/presenceStore');
			await banUser(user.dbUserId);
			banActionStatus = $_('upop.banned');
			setTimeout(() => (banActionStatus = ''), 2200);
		} catch (error) {
			console.warn('[profile] ban failed', error);
			banActionStatus = $_('upop.ban_failed');
		}
	}

	async function handleSendAway() {
		if (!user?.dbUserId || !canBanTarget) return;
		const guest = user;
		try {
			const { sendGuestAway } = await import('$lib/guestVisit');
			if (!await sendGuestAway(guest)) return;
			showToast($_('send_away.done', { values: { name: guest.username } }), 'info');
			closePopout();
		} catch (error) {
			console.warn('[profile] sending a guest away failed', error);
			banActionStatus = $_('send_away.failed');
		}
	}

	async function handleUnbanUser() {
		if (!user?.dbUserId || !canBanTarget) return;
		banActionStatus = $_('upop.unbanning');
		try {
			const { unbanUser } = await import('$lib/presenceStore');
			await unbanUser(user.dbUserId);
			banActionStatus = $_('upop.unbanned');
			setTimeout(() => (banActionStatus = ''), 2200);
		} catch (error) {
			console.warn('[profile] unban failed', error);
			banActionStatus = $_('upop.unban_failed');
		}
	}

	function getUserTopRoleName(candidate?: User | null): string {
		if (!candidate) return 'guest';
		if (candidate.highestRole) return candidate.highestRole;
		return candidate.dbUserId ? 'member' : 'guest';
	}

	function getUserTopRoleLabel(candidate: User, labels = roleLabelMap): string {
		const roleName = getUserTopRoleName(candidate);
		return labels[roleName] || roleName;
	}

	onMount(() => {
		narrowViewport = window.innerWidth <= 640;
		if (browser) {
			document.addEventListener('click', handleClickOutside);
			document.addEventListener('keydown', handleKeydown);
			window.addEventListener('resize', handleViewportChange);
			window.addEventListener('scroll', handleViewportChange, true);
		}
	});

	onDestroy(() => {
		retired = true;
		noteLoad++;
		if (browser) {
			document.removeEventListener('click', handleClickOutside);
			document.removeEventListener('keydown', handleKeydown);
			window.removeEventListener('resize', handleViewportChange);
			window.removeEventListener('scroll', handleViewportChange, true);
		}
	});
</script>

<svelte:window on:beforeunload={warnUnsavedNote} />

<!-- The small card and the full page show the same parts, so each is written once. -->
{#snippet portrait()}
	<span class="pop-av" data-presence={presence}>
		{#if liveUser?.profilePicture}
			<ProfileMedia src={mediaUrl(liveUser?.profilePicture)} alt="" decorative class="pop-av__pic" />
		{:else}
			<span class="pop-av__stamp" aria-hidden="true">{stampInitial(popoutDisplayName)}</span>
		{/if}
		{#if liveUser?.overlayUrl && $profileDecorationsVisible}
			<ProfileDecoration user={liveUser} class="popout-avatar-overlay" />
		{/if}
		<span class="pop-av__presence" aria-hidden="true"></span>
	</span>
{/snippet}

{#snippet who(pronouns: string)}
	<div class="pop-who">
		<h3 class="pop-name" id={titleId}>
			<ProfileName username={popoutDisplayName} font={liveUser?.usernameFont} color={identityColor} theme={worn} />
		</h3>
		<p class="pop-meta">
			{#if knownHandle(liveUser, $userHandles)}
				<button type="button" class="pop-handle" title={$_('upop.copy_handle')} on:click={copyHandle}>{handleLabel(liveUser, $userHandles)}</button>
			{:else}
				<span>{liveUser?.username ?? ''}</span>
			{/if}
			{#if pronouns}<span class="pop-pronouns">{pronouns}</span>{/if}
			{#if roleWord}<span class="w-role" title={liveUser ? getUserTopRoleLabel(liveUser, roleLabelMap) : ''}>{roleWord}</span>{/if}
		</p>
		<p class="pop-presence">
			<span class="pop-presence__dot" data-presence={presence} aria-hidden="true"></span>
			<span class="pop-presence__text">{[presenceWord, liveUser?.statusMessage].filter(Boolean).join(' · ')}</span>
		</p>
		{#if localNickname}
			<p class="pop-aside">{$_('upop.nickname_here')} · {liveUser?.username ?? ''}</p>
		{/if}
	</div>
{/snippet}

{#snippet badges()}
	{#if liveUser && (user?.badges?.length ?? 0) > 0}
		<div class="pop-badges">
			<RoleBadge user={liveUser} size="md" mode="custom" />
		</div>
	{/if}
{/snippet}

{#snippet actions()}
	<UserPopoutActions
		onClose={closePopout}
		{isOwnProfile}
		{profileExpanded}
		inSidePanel={surface === 'panel'}
		user={liveUser}
		{localNickname}
		localNicknamesEnabled={$displayEnhancementSettingsStore.localNicknamesEnabled}
		canManageRoles={canManageRoles}
		canBanUser={canBanTarget}
		targetRole={user?.highestRole || 'member'}
		roles={popoutRoles}
		hiddenRoleCount={hiddenRoleCount}
		roleActionStatus={roleActionStatus}
		onSetRole={setUserRole}
		isBanned={isTargetBanned}
		banActionStatus={banActionStatus}
		onBanUser={handleBanUser}
		onUnbanUser={handleUnbanUser}
		onSendAway={() => void handleSendAway()}
		onOpenDM={() => void openDM()}
		onOpenFullProfile={openFullProfile}
		onEditProfile={openProfileSettings}
		onEditPage={paged && canHavePage ? editPage : null}
		onRemovePage={canRemovePage ? () => void handleRemovePage() : null}
		onVoiceCall={handleVoiceCall}
		onVideoCall={handleVideoCall}
		onScreenShare={handleScreenShare}
		onSetLocalNickname={promptSetLocalNickname}
		onClearLocalNickname={clearLocalNickname}
	/>
{/snippet}

{#snippet facts(withBadges = true)}
	{#if withBadges}{@render badges()}{/if}
	<dl class="w-pop__facts pop-facts">
		<dt>{$_('upop.role')}</dt>
		<dd>{liveUser ? [getUserTopRoleLabel(liveUser, roleLabelMap), ...rolesHeldBy($listedRoles, $roleHolders, liveUser.dbUserId).map((role) => role.name)].filter(Boolean).join(', ') : ''}</dd>
		{#if joinedLine}
			<dt>{$_('user.popout.member_since')}</dt>
			<dd>{joinedLine}</dd>
		{/if}
	</dl>
	{@render links()}
{/snippet}

<!-- What only this visitor sees: a timeout they may lift, the nickname on this device, the private note. -->
{#snippet personal()}
	{#if !isOwnProfile && liveUser}<MemberTimeoutCard user={liveUser} />{/if}

	{#if nicknameEditing}
		<div class="pop-line">
			<label class="pop-line__label" for="{titleId}-nickname">{$_('upop.nickname_here')}</label>
			<input
				id="{titleId}-nickname"
				class="w-field pop-line__field"
				type="text"
				maxlength={MAX_LOCAL_NICKNAME_LENGTH}
				autocomplete="off"
				bind:this={nicknameInput}
				bind:value={nicknameDraft}
				on:keydown={handleNicknameKeydown}
			/>
			<div class="pop-line__actions">
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={() => (nicknameEditing = false)}>{$_('common.cancel')}</button>
				<button type="button" class="w-btn w-btn--sm" on:click={saveLocalNickname}>{$_('upop.save_nickname')}</button>
			</div>
		</div>
	{/if}

	<!-- The private note: a quiet one-line field that only you see. -->
	{#if !isOwnProfile && $displayEnhancementSettingsStore.userNotesEnabled && noteSubject}
		<div class="pop-note">
			<textarea
				class="w-field pop-note__field"
				rows="1"
				maxlength={MAX_USER_NOTE_LENGTH}
				bind:value={userNoteDraft}
				on:input={() => queueMicrotask(retainNoteDraft)}
				on:keydown={handleNoteKeydown}
				on:blur={() => void saveUserNoteDraft()}
				disabled={!noteReady}
				readonly={noteBusy}
				aria-busy={noteBusy}
				aria-label={$_('upop.note_aria', { values: { name: popoutDisplayName } })}
				aria-describedby="{titleId}-note-status"
				placeholder={$_('user.popout.note_placeholder')}
			></textarea>
			<p class="pop-note__status" id="{titleId}-note-status" role="status">
				{userNoteStatus}{#if userNoteDraft.length > MAX_USER_NOTE_LENGTH - 80}<span class="pop-note__count">{userNoteDraft.length} / {MAX_USER_NOTE_LENGTH}</span>{/if}
			</p>
			{#if noteProblemText}
				<div class="w-notice pop-note__problem" role="alert">
					<Icon name="alert" size={16} />
					<p class="w-notice__title">{noteProblemText.title}</p>
					<p class="w-notice__text">{noteProblemText.text}</p>
					<div class="w-notice__actions">
						{#if noteProblemText.canDownload}
							<button type="button" class="w-btn w-btn--sm" on:click={downloadNoteDraft}>{$_('notebook.download_draft')}</button>
						{/if}
						<button type="button" class="w-btn w-btn--sm" on:click={reloadSavedNote} disabled={noteBusy}>{noteProblemText.retryLabel}</button>
					</div>
				</div>
			{/if}
			{#if legacyNotesFound}
				<p class="pop-aside">{$_('upop.legacy_notes')}</p>
			{/if}
		</div>
	{/if}
{/snippet}

{#snippet links()}
	{#if $displayEnhancementSettingsStore.showConnectionsEnabled && connectionRows.length > 0}
		<section class="pop-links" aria-label={$_('notebook.links')}>
			<h4 class="w-kicker">{$_('notebook.links')}</h4>
			<ul>
				{#each connectionRows as row (row.label + row.value)}
					<li>
						{#if row.url}
							<a href={row.url} target="_blank" rel="noopener noreferrer"><Icon name="link" size={14} />{row.label}</a>
						{:else}
							<span>{row.value}</span>
						{/if}
					</li>
				{/each}
			</ul>
		</section>
	{/if}
{/snippet}

{#if isOpen && user}
	{#if profileExpanded}
		<button type="button" class="profile-full-backdrop" use:portal tabindex="-1" aria-label={$_('upop.close_full')} on:click={closePopout}></button>
	{/if}
	<div
		class="popout-container"
		class:profile-expanded={profileExpanded}
		class:profile-docked={surface === 'panel' && !profileExpanded}
		class:profile-paged={paged}
		class:profile-paged--small={paged && !pageHint && !pageEditing}
		class:profile-paged--fit={paged && !worn && !pageEditing}
		class:w-wears={Boolean(worn)}
		{...wearAttributes(worn)}
		bind:this={popoutElement}
		use:placeProfile={surface === 'popout' || profileExpanded}
		use:keepOnScreen
		style="{surface === 'popout' && !profileExpanded ? `top: ${position.top}px;${narrowViewport ? '' : ` left: ${position.left}px;`}` : ''}{PAPER}{wearStyle(worn)}{inkStyle}"
		role={surface === 'panel' && !profileExpanded ? 'region' : 'dialog'}
		aria-labelledby={titleId}
		aria-modal={profileExpanded ? 'true' : undefined}
		tabindex="-1"
		on:click|stopPropagation
		on:keydown|stopPropagation={handleProfileKeydown}
	>
		<div class="pop-tools">
			{#if paged && !pageEditing && $profileDecorationsVisible && (pageHint || liveUser?.bannerUrl)}
				<button type="button" class="w-ibtn w-ibtn--sm" aria-pressed={plain} aria-label={$_('ppage.plain')} title={$_('ppage.plain')} on:click={() => (plain = !plain)}>
					<Icon name={plain ? 'palette' : 'eyeOff'} size={16} />
				</button>
			{/if}
			{#if surface !== 'panel' && !pageEditing}
				<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('upop.keep_panel')} title={$_('upop.keep_panel')} on:click={keepInProfilePanel}>
					<Icon name="sidebarRight" size={16} />
				</button>
			{/if}
			<button type="button" class="w-ibtn w-ibtn--sm" aria-label={profileExpanded ? $_('upop.close_full') : $_('upop.close_profile')} on:click={closePopout}>
				<Icon name="x" size={16} />
			</button>
		</div>

		{#if paged && liveUser}
			{#key liveUser.dbUserId ?? liveUser.id}
				<svelte:component this={PageView}
					bind:this={pageView}
					bind:look={pageLook}
					bind:dirty={pageDirty}
					bind:editing={pageEditing}
					user={liveUser}
					name={popoutDisplayName}
					own={isOwnProfile}
					editable={canHavePage}
					{startEditing}
					{plain}
					{portrait}
					{who}
					{actions}
					{facts}
					{personal}
					onask={isGuestAccount($currentUser) ? undefined : askToPlay}
				/>
			{/key}
		{:else}
			{#if $profileDecorationsVisible && (liveUser?.bannerUrl || worn?.look)}
				<div class="pop-banner" class:pop-banner--scene={!liveUser?.bannerUrl}>
					{#if liveUser?.bannerUrl}<ProfileMedia src={mediaUrl(liveUser?.bannerUrl)} alt="" decorative class="popout-banner-img" />{/if}
				</div>
			{/if}

			<div class="popout-body">
				<!-- Identity first (§8.9): stamp, name in ink, role word, presence. -->
				<header class="pop-id">
					<button type="button" class="pop-open" data-profile-expand={isOwnProfile ? undefined : ''} aria-label={$_('user.popout.view_full_profile')} title={$_('user.popout.view_full_profile')} on:click={openFullProfile}>
						<span class="pp-portrait" data-frame={$profileDecorationsVisible && !plain ? pageHint?.frame ?? 'none' : 'none'}>{@render portrait()}</span>
					</button>
					{@render who(pageHint?.pronouns ?? '')}
				</header>

				{#if liveUser?.bio}
					<p class="pop-bio">{liveUser.bio}</p>
				{/if}
				{@render badges()}

				{#if pageHint && !isOwnProfile}
					<button type="button" class="pop-visit" on:click={openFullProfile}><span>{$_('ppage.visit', { values: { name: popoutDisplayName } })}</span><Icon name="arrowRight" size={16} /></button>
				{/if}

				{@render actions()}
				{@render personal()}

				{#if joinedLine}
					<p class="pop-since">{$_('user.popout.member_since')} {joinedLine}</p>
				{/if}
				{@render links()}
			</div>
		{/if}
	</div>
{/if}
