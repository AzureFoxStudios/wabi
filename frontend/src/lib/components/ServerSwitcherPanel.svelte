<!--
	Saved servers (design contract §8.1, §7.13): the switcher overlays the sidebar at the sidebar's
	width (never below a usable 280px), beside the server rail, and never covers center stage
	beyond that floor; on phones it is a bottom sheet over a scrim.

	- Head (96px, ending on the shared masthead rule): kicker "SAVED SERVERS", the current server
	  in serif 18 and its host in mono without the scheme. Under the rule: "Each server keeps its
	  own account." (multi-server is not federation: every row is its own server with its own
	  sign-in).
	- Rows are 52px: the server icon (or the ensō, or an initial under neutral branding) 28, the
	  name over the host, an ink badge for unread followed channels. The current server takes the
	  selection grammar (--w-raise, aria-current="page"). Rename, take-out-of-folder and remove
	  live in the row's ⋯ menu; remove asks first.
	- Shortcuts (recent and followed channels) is a disclosure, closed until asked for.
	- "Add server" is a default button in the 80px footer band, on the shared footer rule.
	- Esc closes it and focus returns to whatever opened it. Roles and kit classes only.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import HostLink from './HostLink.svelte';
	import { createEventDispatcher, onDestroy, onMount, tick } from 'svelte';
	import { longpress } from '$lib/actions/longpress';
	import { inkLogo } from '$lib/actions/inkLogo';
	import { modalFocus } from '$lib/actions/modalFocus';
	import { followUnreadCountsByServer } from '$lib/followingSnapshots';
	import { parseInvitation } from '$lib/hostInvites';
	import { serverMeantBy } from '$lib/serverAddress';
	import { normalizeServerUrl, schemeFor } from '$lib/serverUrl';
	import { confirmAction, isConfirmOpen } from '$lib/confirm';
	import { layoutStore } from '$lib/layoutStore';
	import { isTauriRuntime } from '$lib/tauri-platform';
	import { serverHostLabel, serverUnreadBadge, serverUnreadLabel } from '$lib/serverSwitcherLabels';
	import { waitsToBeOpened } from '$lib/tunnelDoor';
	import { desktopServerRailWidth, switcherPanelGeometry } from '$lib/serverSwitcherLayout';
	import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Menu from '$lib/components/ui/Menu.svelte';
	import ModeTabsDrawer from './ModeTabsDrawer.svelte';
	import {
		currentSavedServer,
		createSavedServerFolder,
		moveSavedServerToFolder,
		openUnsavedServer,
		removeSavedServer,
		reorderSavedServer,
		reorderSavedServerRailItem,
		renameSavedServerFolder,
		renameLocalSavedServer,
		savedServerRailItems,
		setUseNeutralBranding,
		openSavedServer,
		type SavedServerRailItem,
		type SavedServerView
	} from '$lib/savedServers';

	const dispatch = createEventDispatcher<{
		close: void;
	}>();

	export let mobile = false;
	export let dockSide: 'left' | 'right' = 'left';
	/** How often somebody asked to join or create: each time that part stands on top, ready to type in. */
	export let joinOrCreate = 0;

	type MobileMoveState =
		| {
				kind: 'server';
				serverUrl: string;
				label: string;
				sourceFolderId: string | null;
		  }
		| {
				kind: 'folder';
				itemId: string;
				label: string;
		  }
		| null;

	type MobileDragState = {
		x: number;
		y: number;
	};

	type MobileDropPreview =
		| {
				kind: 'group-position';
				itemId: string;
				position: 'before' | 'after';
		  }
		| {
				kind: 'join-folder';
				itemId: string;
		  }
		| {
				kind: 'row-position';
				serverUrl: string;
				itemId: string;
				position: 'before' | 'after';
		  }
		| {
				kind: 'make-folder';
				serverUrl: string;
		  }
		| null;

	const MOBILE_MOVE_SUPPRESS_MS = 700;
	const MOBILE_AUTO_SCROLL_EDGE_PX = 88;
	const MOBILE_AUTO_SCROLL_MAX_STEP = 18;

	let manualServerUrl = '';
	let editingUrl: string | null = null;
	let aliasDraft = '';
	let editingFolderId: string | null = null;
	let folderNameDraft = '';
	let expandedFolderIds = new Set<string>();
	let mobileFolderStateInitialized = false;
	let mobileMove: MobileMoveState = null;
	let mobileDragState: MobileDragState | null = null;
	let mobileDropPreview: MobileDropPreview = null;
	let suppressTapUntil = 0;
	let mobileAutoScrollFrame: number | null = null;
	let switcherListElement: HTMLDivElement | null = null;
	let brokenImageUrls = new Set<string>();
	let showcaseServer: SavedServerView | null = null;
	// Shortcuts stay closed until asked for: the switcher's job is choosing a server.
	let utilityPanelExpanded = false;
	let addServerExpanded = false;
	let joinFirst = false;
	let askingServer = false;
	/** Grows with each question to a server and whenever the form changes: an answer that comes later belongs to nobody. */
	let question = 0;
	/** What is wrong with what was typed, as a line of the word files. */
	let addressProblem = '';
	let addServerInput: HTMLInputElement | null = null;
	let addServerPanel: HTMLElement | null = null;
	let addServerButton: HTMLButtonElement | null = null;
	let panelElement: HTMLElement | null = null;
	let opener: HTMLElement | null = null;

	const uid = Math.random().toString(36).slice(2, 8);
	const kickerId = `switcher-kicker-${uid}`;
	const titleId = `switcher-title-${uid}`;
	const shortcutsId = `switcher-shortcuts-${uid}`;
	const addInputId = `switcher-add-${uid}`;

	// The panel places itself: beside the server rail, at the sidebar's own width with a usable
	// floor (lib/serverSwitcherLayout.ts). It does not rely on how MainLayout sizes the overlay
	// element around it; the rest of that overlay lets the pointer through.
	$: geometry = switcherPanelGeometry($layoutStore.channelSidebarWidth, $desktopServerRailWidth);

	function close(): void {
		dispatch('close');
	}

	/** The phone sheet is modal (focus trap, Esc, focus return); the desktop overlay is not. */
	function sheetFocus(node: HTMLElement, enabled: boolean) {
		let handle: ReturnType<typeof modalFocus> | null = enabled ? modalFocus(node, close) : null;
		return {
			update(next: boolean) {
				if (next && !handle) handle = modalFocus(node, close);
				else if (!next && handle) {
					handle.destroy();
					handle = null;
				}
			},
			destroy() {
				handle?.destroy();
			}
		};
	}

	function handleWindowKeydown(event: KeyboardEvent): void {
		if (mobile || event.key !== 'Escape' || event.defaultPrevented || isConfirmOpen()) return;
		event.preventDefault();
		close();
	}

	function startEditing(server: SavedServerView): void {
		editingUrl = server.url;
		aliasDraft = server.localAlias || '';
	}

	function stopEditing(): void {
		editingUrl = null;
		aliasDraft = '';
	}

	function saveAlias(url: string): void {
		renameLocalSavedServer(url, aliasDraft);
		stopEditing();
	}

	function getServerTitle(server: SavedServerView): string {
		const canonicalName =
			server.frontendMetadata?.displayName ||
			server.launchPageBranding?.brandName ||
			server.url;
		if (server.localAlias && server.localAlias !== canonicalName) {
			return `${canonicalName}\n${server.url}`;
		}
		return canonicalName;
	}

	function handleServerRowSelect(server: SavedServerView): void {
		if (shouldSuppressMobileTap()) return;
		openSavedServer(server);
		dispatch('close');
	}

	async function removeServer(server: SavedServerView): Promise<void> {
		const remove = await confirmAction({
			title: $_('switcher.remove_title', { values: { name: server.effectiveName } }),
			body: $_('switcher.remove_body'),
			confirm: $_('servers.remove'),
			danger: true
		});
		if (!remove) return;
		removeSavedServer(server.url);
		if (editingUrl === server.url) {
			stopEditing();
		}
	}

	function rowMenuItems(server: SavedServerView, item: SavedServerRailItem): MenuEntry[] {
		const items: MenuEntry[] = [
			{ id: 'rename', label: $_('switcher.rename_device'), icon: 'pencil', onSelect: () => startEditing(server) }
		];
		if (item.kind === 'folder') {
			items.push({ id: 'ungroup', label: $_('switcher.take_out_folder'), icon: 'folder', onSelect: () => ungroupServer(server.url) });
		}
		items.push({ id: 'remove', label: $_('switcher.remove_saved'), icon: 'trash', danger: true, onSelect: () => void removeServer(server) });
		return items;
	}

	function folderMenuItems(item: Extract<SavedServerRailItem, { kind: 'folder' }>): MenuEntry[] {
		return [
			{ id: 'rename-folder', label: $_('switcher.rename_folder'), icon: 'pencil', onSelect: () => startEditingFolder(item.folder.id, item.folder.name || '') }
		];
	}

	function editorKeydown(event: KeyboardEvent, save: () => void, cancel: () => void): void {
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key === 'Enter') {
			event.preventDefault();
			save();
		}
		if (event.key === 'Escape') {
			// The field's own Esc cancels the edit; it never also closes the switcher.
			event.preventDefault();
			event.stopPropagation();
			cancel();
		}
	}

	function ungroupServer(url: string): void {
		moveSavedServerToFolder(url, null);
		if (editingUrl === url) {
			stopEditing();
		}
	}

	function startEditingFolder(folderId: string, currentName: string): void {
		editingFolderId = folderId;
		folderNameDraft = currentName;
		if (mobile) {
			expandedFolderIds = new Set([...expandedFolderIds, folderId]);
		}
	}

	function stopEditingFolder(): void {
		editingFolderId = null;
		folderNameDraft = '';
	}

	function saveFolderName(folderId: string): void {
		renameSavedServerFolder(folderId, folderNameDraft);
		stopEditingFolder();
	}

	function refuseAddress(problem: string): void {
		addressProblem = problem;
		addServerInput?.focus();
	}

	/** The link, when it is a whole invitation. Typed without "https://" it has http only where an invitation may: in one's own network. */
	function wholeInvitation(given: string): string | null {
		for (const link of /^https?:\/\//i.test(given) ? [given] : [`${schemeFor(given)}://${given}`, `https://${given}`]) {
			try {
				parseInvitation(link);
				return link;
			} catch {
				// Not the whole link, or not with this beginning.
			}
		}
		return null;
	}

	function openInvitation(link: string): void {
		// In a browser an invitation opens on the page of its own server.
		const to = new URL(isTauriRuntime() ? `/join#ticket=${encodeURIComponent(link)}` : link, window.location.href).href;
		const samePage = to.split('#')[0] === window.location.href.split('#')[0];
		window.location.assign(to);
		// From one invitation to another only the part behind "#" changes. That loads nothing, and the page reads it when it loads.
		if (samePage) window.location.reload();
	}

	async function handleOpenManualServer(): Promise<void> {
		if (askingServer) return;
		const given = manualServerUrl.trim();
		// Every Wabi has its page for invitations there, so this is one, or what is left of one.
		if (/^[^?#]*\/join\/?(?:[?#]|$)/i.test(given)) {
			const link = wholeInvitation(given);
			if (link) openInvitation(link);
			else refuseAddress('join_page.problem_link');
			return;
		}
		const typed = normalizeServerUrl(given);
		if (!typed) {
			refuseAddress('opening_page.problem_address');
			return;
		}
		const mine = ++question;
		askingServer = true;
		const server = await serverMeantBy(typed);
		if (mine !== question) return;
		askingServer = false;
		if (!server) {
			refuseAddress(typed.startsWith('http:') ? 'join_page.problem_unreachable_home' : 'join_page.problem_unreachable');
			return;
		}
		openUnsavedServer(server);
		manualServerUrl = '';
		addServerExpanded = false;
	}

	async function openAddServerPanel(): Promise<void> {
		addServerExpanded = true;
		await tick();
		addServerPanel?.scrollIntoView({ block: 'nearest' });
		addServerInput?.focus();
	}

	/** What was typed changed, or the form closes. */
	function forgetQuestion(): void {
		question += 1;
		askingServer = false;
		addressProblem = '';
	}

	async function closeAddServerPanel(): Promise<void> {
		addServerExpanded = false;
		joinFirst = false;
		forgetQuestion();
		manualServerUrl = '';
		await tick();
		addServerButton?.focus();
	}

	function canRenderServerImage(url: string | null | undefined, failedUrls: ReadonlySet<string>): boolean {
		return Boolean(url && !failedUrls.has(url));
	}

	function markImageBroken(url: string | null | undefined): void {
		if (!url || brokenImageUrls.has(url)) return;
		const next = new Set(brokenImageUrls);
		next.add(url);
		brokenImageUrls = next;
	}

	function armMobileTapSuppression(): void {
		suppressTapUntil = Date.now() + MOBILE_MOVE_SUPPRESS_MS;
	}

	function shouldSuppressMobileTap(): boolean {
		return mobile && Date.now() < suppressTapUntil;
	}

	function groupMembers(item: SavedServerRailItem): SavedServerView[] {
		return item.kind === 'folder' ? item.folder.members : [item.server];
	}

	function getShowcaseServer(items: SavedServerRailItem[], active: SavedServerView | null): SavedServerView | null {
		if (active) return active;
		for (const item of items) {
			if (item.kind === 'folder') {
				if (item.folder.activeMember) return item.folder.activeMember;
				if (item.folder.members[0]) return item.folder.members[0];
				continue;
			}
			return item.server;
		}
		return null;
	}

	function toggleFolderExpanded(folderId: string): void {
		const next = new Set(expandedFolderIds);
		if (next.has(folderId)) {
			next.delete(folderId);
		} else {
			next.add(folderId);
		}
		expandedFolderIds = next;
	}

	function isFolderExpanded(folderId: string, phone = mobile, openIds = expandedFolderIds): boolean {
		return !phone || openIds.has(folderId);
	}

	function shouldRenderGroupMembers(item: SavedServerRailItem, phone = mobile, openIds = expandedFolderIds): boolean {
		return item.kind !== 'folder' || isFolderExpanded(item.folder.id, phone, openIds);
	}

	function avatarText(server: SavedServerView): string {
		return server.effectiveName.charAt(0).toUpperCase();
	}

	function getServerFollowUnreadCount(serverUrl: string, counts: Record<string, number> = $followUnreadCountsByServer): number {
		return counts[serverUrl] || 0;
	}

	function cancelMobileMove(): void {
		stopMobileAutoScroll();
		mobileMove = null;
		mobileDragState = null;
		mobileDropPreview = null;
	}

	function endMobileDragSession(): void {
		stopMobileAutoScroll();
		mobileDragState = null;
		mobileDropPreview = null;
	}

	function handleFolderHeaderTap(folderId: string): void {
		if (shouldSuppressMobileTap()) {
			return;
		}
		toggleFolderExpanded(folderId);
	}

	function beginMobileDragFromTouch(event?: TouchEvent): void {
		const touch = event?.touches?.[0] || event?.changedTouches?.[0];
		if (!touch) {
			endMobileDragSession();
			return;
		}
		mobileDragState = {
			x: touch.clientX,
			y: touch.clientY
		};
		mobileDropPreview = resolveMobileDropPreview(touch.clientX, touch.clientY);
	}

	function getRailItemById(itemId: string): SavedServerRailItem | null {
		return $savedServerRailItems.find((item) => item.id === itemId) || null;
	}

	function stopMobileAutoScroll(): void {
		if (mobileAutoScrollFrame !== null && typeof window !== 'undefined') {
			window.cancelAnimationFrame(mobileAutoScrollFrame);
		}
		mobileAutoScrollFrame = null;
	}

	function getMobileAutoScrollDelta(y: number): number {
		if (!switcherListElement) return 0;
		const rect = switcherListElement.getBoundingClientRect();
		const maxScrollTop = switcherListElement.scrollHeight - switcherListElement.clientHeight;
		if (y <= rect.top && switcherListElement.scrollTop > 0) {
			return -MOBILE_AUTO_SCROLL_MAX_STEP;
		}
		if (y >= rect.bottom && switcherListElement.scrollTop < maxScrollTop) {
			return MOBILE_AUTO_SCROLL_MAX_STEP;
		}

		const fromTop = y - rect.top;
		const fromBottom = rect.bottom - y;
		if (fromTop < MOBILE_AUTO_SCROLL_EDGE_PX && switcherListElement.scrollTop > 0) {
			const strength = (MOBILE_AUTO_SCROLL_EDGE_PX - fromTop) / MOBILE_AUTO_SCROLL_EDGE_PX;
			return -Math.max(6, Math.round(MOBILE_AUTO_SCROLL_MAX_STEP * strength));
		}
		if (fromBottom < MOBILE_AUTO_SCROLL_EDGE_PX && switcherListElement.scrollTop < maxScrollTop) {
			const strength = (MOBILE_AUTO_SCROLL_EDGE_PX - fromBottom) / MOBILE_AUTO_SCROLL_EDGE_PX;
			return Math.max(6, Math.round(MOBILE_AUTO_SCROLL_MAX_STEP * strength));
		}
		return 0;
	}

	function runMobileAutoScroll(): void {
		mobileAutoScrollFrame = null;
		if (!mobile || !mobileDragState || !switcherListElement) return;
		const delta = getMobileAutoScrollDelta(mobileDragState.y);
		if (!delta) return;
		switcherListElement.scrollTop += delta;
		mobileDropPreview = resolveMobileDropPreview(mobileDragState.x, mobileDragState.y);
		if (typeof window !== 'undefined') {
			mobileAutoScrollFrame = window.requestAnimationFrame(runMobileAutoScroll);
		}
	}

	function syncMobileAutoScroll(y: number): void {
		const delta = getMobileAutoScrollDelta(y);
		if (!delta) {
			stopMobileAutoScroll();
			return;
		}
		if (mobileAutoScrollFrame === null && typeof window !== 'undefined') {
			mobileAutoScrollFrame = window.requestAnimationFrame(runMobileAutoScroll);
		}
	}

	function resolveMobileDropPreview(x: number, y: number): MobileDropPreview {
		if (!mobile || !mobileMove || typeof document === 'undefined') return null;
		const touchedElement = document.elementFromPoint(x, y) as HTMLElement | null;
		if (!touchedElement) return null;

		if (mobileMove.kind === 'folder') {
			const folderGroup = touchedElement.closest<HTMLElement>('[data-drop-group-id]');
			const itemId = folderGroup?.dataset.dropGroupId?.trim() || '';
			if (!folderGroup || !itemId || itemId === mobileMove.itemId) {
				return null;
			}
			const rect = folderGroup.getBoundingClientRect();
			return {
				kind: 'group-position',
				itemId,
				position: y < rect.top + rect.height / 2 ? 'before' : 'after'
			};
		}

		const rowElement = touchedElement.closest<HTMLElement>('[data-drop-row-url]');
		if (rowElement) {
			const serverUrl = rowElement.dataset.dropRowUrl?.trim() || '';
			const itemId = rowElement.dataset.dropRowItemId?.trim() || '';
			const itemKind = rowElement.dataset.dropRowItemKind === 'folder' ? 'folder' : 'server';
			if (serverUrl && itemId && serverUrl !== mobileMove.serverUrl) {
				const rect = rowElement.getBoundingClientRect();
				const localY = y - rect.top;
				if (itemKind === 'server' && localY > rect.height * 0.28 && localY < rect.height * 0.72) {
					return {
						kind: 'make-folder',
						serverUrl
					};
				}
				return {
					kind: 'row-position',
					serverUrl,
					itemId,
					position: localY < rect.height / 2 ? 'before' : 'after'
				};
			}
		}

		const groupElement = touchedElement.closest<HTMLElement>('[data-drop-group-id]');
		const itemId = groupElement?.dataset.dropGroupId?.trim() || '';
		const groupKind = groupElement?.dataset.dropGroupKind === 'folder' ? 'folder' : 'server';
		const folderId = groupElement?.dataset.dropGroupFolderId?.trim() || null;
		const groupServerUrl = groupElement?.dataset.dropGroupServerUrl?.trim() || '';
		if (!groupElement || !itemId) {
			return null;
		}
		if (groupKind === 'server' && groupServerUrl === mobileMove.serverUrl) {
			return null;
		}

		const rect = groupElement.getBoundingClientRect();
		const localY = y - rect.top;
		if (groupKind === 'folder') {
			const upperBand = rect.height * 0.24;
			const lowerBand = rect.height * 0.76;
			if (localY < upperBand) {
				return {
					kind: 'group-position',
					itemId,
					position: 'before'
				};
			}
			if (localY > lowerBand) {
				return {
					kind: 'group-position',
					itemId,
					position: 'after'
				};
			}
			if (folderId && folderId !== mobileMove.sourceFolderId) {
				return {
					kind: 'join-folder',
					itemId
				};
			}
			return null;
		}

		return {
			kind: 'group-position',
			itemId,
			position: localY < rect.height / 2 ? 'before' : 'after'
		};
	}

	function applyMobileDropPreview(preview: Exclude<MobileDropPreview, null>): void {
		if (!mobileMove) return;
		if (preview.kind === 'group-position') {
			const item = getRailItemById(preview.itemId);
			if (!item) return;
			if (mobileMove.kind === 'folder') {
				moveMobileFolder(item, preview.position);
				return;
			}
			moveMobileServerAroundGroup(item, preview.position);
			return;
		}

		if (preview.kind === 'join-folder') {
			const item = getRailItemById(preview.itemId);
			if (item?.kind === 'folder') {
				joinMobileServerToFolder(item);
			}
			return;
		}

		if (preview.kind === 'make-folder') {
			createMobileServerFolder(preview.serverUrl);
			return;
		}

		const item = getRailItemById(preview.itemId);
		const server = item ? groupMembers(item).find((member) => member.url === preview.serverUrl) || null : null;
		if (item && server) {
			moveMobileServerRelativeToServer(server, item, preview.position);
		}
	}

	function handleGlobalTouchMove(event: TouchEvent): void {
		if (!mobileDragState || !mobileMove) return;
		const touch = event.touches[0] || event.changedTouches[0];
		if (!touch) return;
		event.preventDefault();
		mobileDragState = {
			x: touch.clientX,
			y: touch.clientY
		};
		mobileDropPreview = resolveMobileDropPreview(touch.clientX, touch.clientY);
		syncMobileAutoScroll(touch.clientY);
	}

	function handleGlobalTouchEnd(event: TouchEvent): void {
		if (!mobileDragState || !mobileMove) return;
		armMobileTapSuppression();
		const touch = event.changedTouches[0] || event.touches[0];
		const resolvedPreview =
			(touch ? resolveMobileDropPreview(touch.clientX, touch.clientY) : mobileDropPreview) || mobileDropPreview;
		if (resolvedPreview) {
			applyMobileDropPreview(resolvedPreview);
			return;
		}
		endMobileDragSession();
	}

	function startMobileFolderMove(
		item: Extract<SavedServerRailItem, { kind: 'folder' }>,
		event?: TouchEvent
	): void {
		if (!mobile) return;
		armMobileTapSuppression();
		stopEditing();
		stopEditingFolder();
		expandedFolderIds = new Set([...expandedFolderIds, item.folder.id]);
		mobileMove = {
			kind: 'folder',
			itemId: item.id,
			label: item.folder.effectiveName
		};
		beginMobileDragFromTouch(event);
	}

	function startMobileServerMove(
		server: SavedServerView,
		item: SavedServerRailItem,
		event?: TouchEvent
	): void {
		if (!mobile) return;
		armMobileTapSuppression();
		stopEditing();
		stopEditingFolder();
		if (item.kind === 'folder') {
			expandedFolderIds = new Set([...expandedFolderIds, item.folder.id]);
		}
		mobileMove = {
			kind: 'server',
			serverUrl: server.url,
			label: server.effectiveName,
			sourceFolderId: item.kind === 'folder' ? item.folder.id : null
		};
		beginMobileDragFromTouch(event);
	}

	function moveMobileFolder(item: SavedServerRailItem, position: 'before' | 'after'): void {
		if (mobileMove?.kind !== 'folder' || mobileMove.itemId === item.id) return;
		reorderSavedServerRailItem(mobileMove.itemId, item.id, position);
		cancelMobileMove();
	}

	function moveMobileServerAroundGroup(item: SavedServerRailItem, position: 'before' | 'after'): void {
		if (mobileMove?.kind !== 'server') return;
		const targetUrl = position === 'before' ? item.firstUrl : item.lastUrl;
		reorderSavedServer(mobileMove.serverUrl, targetUrl, position, null);
		cancelMobileMove();
	}

	function moveMobileServerRelativeToServer(
		server: SavedServerView,
		item: SavedServerRailItem,
		position: 'before' | 'after'
	): void {
		if (mobileMove?.kind !== 'server' || mobileMove.serverUrl === server.url) return;
		reorderSavedServer(
			mobileMove.serverUrl,
			server.url,
			position,
			item.kind === 'folder' ? item.folder.id : null
		);
		if (item.kind === 'folder') {
			expandedFolderIds = new Set([...expandedFolderIds, item.folder.id]);
		}
		cancelMobileMove();
	}

	function joinMobileServerToFolder(item: Extract<SavedServerRailItem, { kind: 'folder' }>): void {
		if (mobileMove?.kind !== 'server' || mobileMove.sourceFolderId === item.folder.id) return;
		moveSavedServerToFolder(mobileMove.serverUrl, item.folder.id);
		expandedFolderIds = new Set([...expandedFolderIds, item.folder.id]);
		cancelMobileMove();
	}

	function createMobileServerFolder(targetServerUrl: string): void {
		if (mobileMove?.kind !== 'server' || mobileMove.serverUrl === targetServerUrl) return;
		createSavedServerFolder(mobileMove.serverUrl, targetServerUrl);
		cancelMobileMove();
	}

	function ungroupMovingServer(): void {
		if (mobileMove?.kind !== 'server' || !mobileMove.sourceFolderId) return;
		moveSavedServerToFolder(mobileMove.serverUrl, null);
		cancelMobileMove();
	}

	function isMovingServer(url: string, move = mobileMove): boolean {
		return move?.kind === 'server' && move.serverUrl === url;
	}

	function isMovingFolder(itemId: string, move = mobileMove): boolean {
		return move?.kind === 'folder' && move.itemId === itemId;
	}

	function isGroupPreview(itemId: string, position: 'before' | 'after', preview = mobileDropPreview): boolean {
		return (
			preview?.kind === 'group-position' &&
			preview.itemId === itemId &&
			preview.position === position
		);
	}

	function isJoinFolderPreview(itemId: string, preview = mobileDropPreview): boolean {
		return preview?.kind === 'join-folder' && preview.itemId === itemId;
	}

	function isRowPreview(serverUrl: string, position: 'before' | 'after', preview = mobileDropPreview): boolean {
		return (
			preview?.kind === 'row-position' &&
			preview.serverUrl === serverUrl &&
			preview.position === position
		);
	}

	function isMakeFolderPreview(serverUrl: string, preview = mobileDropPreview): boolean {
		return preview?.kind === 'make-folder' && preview.serverUrl === serverUrl;
	}

	$: if (mobile && !mobileFolderStateInitialized) {
		const next = new Set<string>();
		for (const item of $savedServerRailItems) {
			if (item.kind === 'folder' && item.folder.activeMember) {
				next.add(item.folder.id);
			}
		}
		expandedFolderIds = next;
		mobileFolderStateInitialized = true;
	}

	// First this, then `joining`: written out, so that Svelte sees which one needs the other.
	$: if (joinOrCreate) {
		joinFirst = true;
		addServerExpanded = true;
		void openAddServerPanel();
	}
	$: joining = joinFirst && addServerExpanded;
	$: showcaseServer = getShowcaseServer($savedServerRailItems, $currentSavedServer);

	onMount(() => {
		if (typeof window === 'undefined') return;
		opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
		// The desktop overlay takes focus so it is announced by name; the phone sheet's focus
		// trap does the same for itself.
		if (!mobile) void tick().then(() => {
			if (panelElement && !panelElement.contains(document.activeElement)) panelElement.focus({ preventScroll: true });
		});
		window.addEventListener('touchmove', handleGlobalTouchMove, { passive: false });
		window.addEventListener('touchend', handleGlobalTouchEnd, { passive: false });
		window.addEventListener('touchcancel', handleGlobalTouchEnd, { passive: false });
		return () => {
			stopMobileAutoScroll();
			window.removeEventListener('touchmove', handleGlobalTouchMove);
			window.removeEventListener('touchend', handleGlobalTouchEnd);
			window.removeEventListener('touchcancel', handleGlobalTouchEnd);
		};
	});

	onDestroy(() => {
		question += 1;
		if (mobile || typeof document === 'undefined') return;
		// Back to the "Switch server" button (or whatever opened it), unless focus already moved on.
		const active = document.activeElement;
		const leftWithPanel = !active || active === document.body || (panelElement?.contains(active) ?? false);
		if (leftWithPanel && opener?.isConnected && !opener.closest('[inert]')) opener.focus({ preventScroll: true });
	});
</script>

{#snippet openServerForm()}
	<form class="switcher-add" on:submit|preventDefault={handleOpenManualServer}>
		<label class="w-label" for={addInputId}>{$_(joining ? 'opening_page.address_label' : 'switcher.open_another')}</label>
		<input
			id={addInputId}
			class="w-field w-field--chrome"
			type="text"
			inputmode="url"
			autocomplete="url"
			spellcheck="false"
			bind:this={addServerInput}
			bind:value={manualServerUrl}
			placeholder="wabi.example.org"
			aria-invalid={!!addressProblem || undefined}
			aria-describedby="{addInputId}-foot"
			on:input={forgetQuestion}
			on:keydown={(event) => {
				if (event.key === 'Escape' && !joining) {
					event.preventDefault();
					event.stopPropagation();
					void closeAddServerPanel();
				}
			}}
		/>
		<p class="switcher-add-hint" id="{addInputId}-foot">
			{#if addressProblem}<span class="w-field-error" role="alert"><Icon name="alert" />{$_(addressProblem, { values: { example: 'wabi.example.org' } })}</span>
			{:else}{$_('switcher.add_hint')}{/if}
		</p>
		<div class="switcher-editor-actions">
			{#if !joining}<button type="button" class="w-btn w-btn--quiet" on:click={() => void closeAddServerPanel()}>{$_('common.cancel')}</button>{/if}
			<button type="submit" class="w-btn w-btn--primary" disabled={!manualServerUrl.trim() || askingServer}>{$_(askingServer ? 'connection_badge.connecting' : joining ? 'join_page.join' : 'switcher.open_server')}</button>
		</div>
	</form>
{/snippet}

<svelte:window on:keydown={handleWindowKeydown} />

<section
	class="server-switcher"
	class:mobile
	class:dock-right={dockSide === 'right'}
	style:--switcher-offset={mobile ? null : `${geometry.offset}px`}
	style:--switcher-width={mobile ? null : `${geometry.width}px`}
>
	{#if mobile}
		<!-- Pointer-only affordance: Esc and the close button cover the keyboard. -->
		<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
		<div class="w-scrim switcher-scrim" on:click={close}></div>
	{/if}
	<div
		class="switcher-panel"
		class:w-sheet={mobile}
		role="dialog"
		aria-modal={mobile ? 'true' : undefined}
		aria-labelledby="{kickerId} {titleId}"
		tabindex="-1"
		bind:this={panelElement}
		use:sheetFocus={mobile}
	>
		{#if mobile}<div class="w-sheet__grabber" aria-hidden="true"></div>{/if}
		<header class="switcher-head">
			<div class="switcher-head-row">
				<span class="w-kicker switcher-kicker" id={kickerId}>{$_('servers.saved')}</span>
				<button type="button" class="w-ibtn switcher-close" aria-label={$_('switcher.close')} on:click={close}>
					<Icon name="x" />
				</button>
			</div>
			<h2 class="switcher-current" id={titleId}>{showcaseServer?.effectiveName || $_('switcher.no_server')}</h2>
			{#if showcaseServer}
				<p class="switcher-host w-mono" title={showcaseServer.url}>{serverHostLabel(showcaseServer.url)}</p>
			{/if}
		</header>

		<div class="switcher-body">
			<!-- Under the masthead rule, so the head ends on the shared 96px line. -->
			<div class="switcher-intro">
				{#if joining}
					{#key joinOrCreate}
						<div class="switcher-start" bind:this={addServerPanel}>
							{@render openServerForm()}
							<HostLink button />
						</div>
					{/key}
				{:else}
					<p class="switcher-note">{$_('servers.own_account')}</p>
					<HostLink />
				{/if}
			</div>
			{#if mobile && mobileMove}
				<div class="w-notice w-notice--info switcher-move" role="status">
					<Icon name="grip" size={16} />
					<p class="w-notice__title">{$_('switcher.moving', { values: { name: mobileMove.label } })}</p>
					<p class="w-notice__text">
						{#if mobileDragState}
							{$_('switcher.drop_here')}
						{:else if mobileMove.kind === 'folder'}
							{$_('switcher.drag_group')}
						{:else}
							{$_('switcher.drag_server')}
						{/if}
					</p>
					<div class="w-notice__actions">
						{#if mobileMove.kind === 'server' && mobileMove.sourceFolderId}
							<button type="button" class="w-btn w-btn--sm" on:click={ungroupMovingServer}>{$_('switcher.take_out')}</button>
						{/if}
						<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={cancelMobileMove}>{$_('common.cancel')}</button>
					</div>
				</div>
			{/if}

			<div class="switcher-list" bind:this={switcherListElement}>
				{#each $savedServerRailItems as item (item.id)}
					<div
						class="switcher-group"
						class:in-folder={item.kind === 'folder'}
						class:move-selected={isMovingFolder(item.id, mobileMove)}
						class:drop-before={mobile && isGroupPreview(item.id, 'before', mobileDropPreview)}
						class:drop-after={mobile && isGroupPreview(item.id, 'after', mobileDropPreview)}
						class:drop-join={mobile && isJoinFolderPreview(item.id, mobileDropPreview)}
						data-drop-group-id={mobile ? item.id : undefined}
						data-drop-group-kind={mobile ? item.kind : undefined}
						data-drop-group-folder-id={mobile && item.kind === 'folder' ? item.folder.id : undefined}
						data-drop-group-server-url={mobile && item.kind === 'server' ? item.server.url : undefined}
					>
						{#if item.kind === 'folder'}
							<div class="switcher-folder">
								{#if mobile}
									<button
										type="button"
										class="switcher-folder-toggle"
										aria-expanded={isFolderExpanded(item.folder.id, mobile, expandedFolderIds)}
										use:longpress={{ duration: 430, cancelOnMove: 18, onLongPress: (event) => startMobileFolderMove(item, event) }}
										on:click={() => handleFolderHeaderTap(item.folder.id)}
									>
										<Icon name="chevRight" size={14} class="switcher-folder-chev" />
										<span class="switcher-folder-name">{item.folder.effectiveName}</span>
										<span class="w-count">{item.folder.members.length}</span>
									</button>
								{:else}
									<span class="switcher-folder-toggle switcher-folder-toggle--static">
										<Icon name="folder" size={14} class="switcher-folder-chev" />
										<span class="switcher-folder-name">{item.folder.effectiveName}</span>
										<span class="w-count" aria-label={$_('switcher.n_saved', { values: { count: item.folder.members.length } })}>{item.folder.members.length}</span>
									</span>
								{/if}
								<Menu
									items={folderMenuItems(item)}
									label={$_('switcher.folder_label', { values: { name: item.folder.effectiveName } })}
									triggerLabel={$_('switcher.more_folder', { values: { name: item.folder.effectiveName } })}
									class="w-ibtn w-ibtn--sm switcher-more"
									align="end"
									heading={item.folder.effectiveName}
								>
									<Icon name="more" size={16} />
								</Menu>
							</div>
							{#if editingFolderId === item.folder.id}
								<div class="switcher-editor">
									<label class="w-label" for={`folder-name-${item.folder.id}`}>{$_('switcher.folder_name_label')}</label>
									<input
										id={`folder-name-${item.folder.id}`}
										class="w-field w-field--chrome"
										type="text"
										bind:value={folderNameDraft}
										placeholder={$_('switcher.folder_placeholder')}
										on:keydown={(event) => editorKeydown(event, () => saveFolderName(item.folder.id), stopEditingFolder)}
									/>
									<div class="switcher-editor-actions">
										<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={stopEditingFolder}>{$_('common.cancel')}</button>
										<button type="button" class="w-btn w-btn--primary w-btn--sm" on:click={() => saveFolderName(item.folder.id)}>{$_('common.save')}</button>
									</div>
								</div>
							{/if}
						{/if}

						{#if mobile && mobileMove && !mobileDragState}
							<div class="switcher-move-targets">
								{#if mobileMove.kind === 'folder'}
									<button type="button" class="w-btn w-btn--sm" disabled={mobileMove.itemId === item.id} on:click={() => moveMobileFolder(item, 'before')}>{$_('lore_history.before')}</button>
									<button type="button" class="w-btn w-btn--sm" disabled={mobileMove.itemId === item.id} on:click={() => moveMobileFolder(item, 'after')}>{$_('lore_history.after')}</button>
								{:else}
									<button type="button" class="w-btn w-btn--sm" disabled={item.kind === 'server' && item.server.url === mobileMove.serverUrl} on:click={() => moveMobileServerAroundGroup(item, 'before')}>{$_('switcher.before_group')}</button>
									<button type="button" class="w-btn w-btn--sm" disabled={item.kind === 'server' && item.server.url === mobileMove.serverUrl} on:click={() => moveMobileServerAroundGroup(item, 'after')}>{$_('switcher.after_group')}</button>
									{#if item.kind === 'folder' && mobileMove.sourceFolderId !== item.folder.id}
										<button type="button" class="w-btn w-btn--sm" on:click={() => joinMobileServerToFolder(item)}>{$_('switcher.join_folder')}</button>
									{/if}
								{/if}
							</div>
						{/if}

						{#if shouldRenderGroupMembers(item, mobile, expandedFolderIds)}
							<div class="switcher-rows">
								{#each groupMembers(item) as server (server.url)}
									{@const unread = getServerFollowUnreadCount(server.url, $followUnreadCountsByServer)}
									{@const under = !server.isActive && waitsToBeOpened(server.url) ? $_('switcher.waits') : serverHostLabel(server.url)}
									<div
										class="switcher-row"
										class:active={server.isActive}
										class:editing={editingUrl === server.url}
										class:move-selected={isMovingServer(server.url, mobileMove)}
										class:drop-before={mobile && isRowPreview(server.url, 'before', mobileDropPreview)}
										class:drop-after={mobile && isRowPreview(server.url, 'after', mobileDropPreview)}
										class:drop-make-folder={mobile && isMakeFolderPreview(server.url, mobileDropPreview)}
										data-drop-row-url={mobile ? server.url : undefined}
										data-drop-row-item-id={mobile ? item.id : undefined}
										data-drop-row-item-kind={mobile ? item.kind : undefined}
									>
										<button
											type="button"
											class="switcher-row-main"
											aria-current={server.isActive ? 'page' : undefined}
											aria-label={[server.effectiveName, under, server.isActive ? $_('switcher.current_server') : '', serverUnreadLabel(unread)].filter(Boolean).join(', ')}
											title={getServerTitle(server)}
											on:click={() => handleServerRowSelect(server)}
										>
											<span
												class="switcher-avatar"
												use:longpress={{ duration: 430, cancelOnMove: 18, onLongPress: (event) => startMobileServerMove(server, item, event) }}
											>
												{#if canRenderServerImage(server.effectiveIconUrl, brokenImageUrls)}
													<img
														src={server.effectiveIconUrl}
														alt=""
														use:inkLogo
														on:error={() => markImageBroken(server.effectiveIconUrl)}
													/>
												{:else if server.useNeutralBranding}
													<span class="switcher-initial" aria-hidden="true">{avatarText(server)}</span>
												{:else}
													<span class="switcher-enso" aria-hidden="true"></span>
												{/if}
											</span>
											<span class="switcher-row-text">
												<span class="switcher-row-name">{server.effectiveName}</span>
												<span class="switcher-row-host">{under}</span>
											</span>
											{#if unread > 0}
												<span class="w-badge w-badge--sm switcher-row-badge" aria-hidden="true">{serverUnreadBadge(unread)}</span>
											{/if}
										</button>
										<span class="switcher-row-tray">
											<Menu
												items={rowMenuItems(server, item)}
												label={$_('switcher.actions_for', { values: { name: server.effectiveName } })}
												triggerLabel={$_('switcher.more_for', { values: { name: server.effectiveName } })}
												class="w-ibtn w-ibtn--sm switcher-more"
												align="end"
												heading={server.effectiveName}
											>
												<Icon name="more" size={16} />
											</Menu>
										</span>

										{#if editingUrl === server.url}
											<div class="switcher-editor">
												<label class="w-label" for={`alias-${uid}-${server.url}`}>{$_('switcher.name_device_label')}</label>
												<input
													id={`alias-${uid}-${server.url}`}
													class="w-field w-field--chrome"
													type="text"
													bind:value={aliasDraft}
													placeholder={server.frontendMetadata?.displayName || server.launchPageBranding?.brandName || serverHostLabel(server.url)}
													on:keydown={(event) => editorKeydown(event, () => saveAlias(server.url), stopEditing)}
												/>
												<label class="switcher-check">
													<input
														type="checkbox"
														class="w-check"
														checked={server.useNeutralBranding === true}
														on:change={(event) =>
															setUseNeutralBranding(
																server.url,
																(event.currentTarget as HTMLInputElement).checked
															)}
													/>
													<span>{$_('switcher.hide_branding')}</span>
												</label>
												<div class="switcher-editor-actions">
													<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={stopEditing}>{$_('common.cancel')}</button>
													<button type="button" class="w-btn w-btn--primary w-btn--sm" on:click={() => saveAlias(server.url)}>{$_('switcher.save_name')}</button>
												</div>
											</div>
										{/if}

										{#if mobile && mobileMove?.kind === 'server' && !mobileDragState}
											<div class="switcher-move-targets switcher-move-targets--row">
												{#if isMovingServer(server.url, mobileMove)}
													<span class="w-tag">{$_('switcher.moving_tag')}</span>
												{:else}
													<button type="button" class="w-btn w-btn--sm" on:click={() => moveMobileServerRelativeToServer(server, item, 'before')}>{$_('lore_history.before')}</button>
													<button type="button" class="w-btn w-btn--sm" on:click={() => moveMobileServerRelativeToServer(server, item, 'after')}>{$_('lore_history.after')}</button>
													{#if item.kind === 'server'}
														<button type="button" class="w-btn w-btn--sm" on:click={() => createMobileServerFolder(server.url)}>{$_('switcher.make_folder')}</button>
													{/if}
												{/if}
											</div>
										{/if}
									</div>
								{/each}
							</div>
						{/if}
					</div>
				{:else}
					<div class="w-empty switcher-empty">
						<Icon name="server" />
						<p class="w-empty__title">{$_('switcher.no_saved_title')}</p>
						<p class="w-empty__text">{$_('switcher.no_saved_text')}</p>
					</div>
				{/each}
			</div>

			<div class="switcher-shortcuts">
				<button
					type="button"
					class="w-disclosure switcher-shortcuts-toggle"
					aria-expanded={utilityPanelExpanded}
					aria-controls={shortcutsId}
					on:click={() => (utilityPanelExpanded = !utilityPanelExpanded)}
				>
					<Icon name="chevRight" size={16} />
					<span>{$_('switcher.shortcuts')}</span>
					<span class="switcher-shortcuts-hint">{$_('switcher.shortcuts_hint')}</span>
				</button>
				{#if utilityPanelExpanded}
					<div class="w-disclosure__body switcher-shortcuts-body" id={shortcutsId}>
						<ModeTabsDrawer embedded />
					</div>
				{/if}
			</div>
		</div>

		{#if !joining}
			<footer class="switcher-foot" class:expanded={addServerExpanded} bind:this={addServerPanel}>
				{#if addServerExpanded}
					{@render openServerForm()}
				{:else}
					<button type="button" class="w-btn switcher-add-btn" aria-expanded="false" bind:this={addServerButton} on:click={() => void openAddServerPanel()}>
						<Icon name="plus" size={16} />{$_('servers.add')}
					</button>
				{/if}
			</footer>
		{/if}
	</div>

	{#if mobile && mobileMove && mobileDragState}
		<div
			class="switcher-drag-ghost"
			style:--drag-x={`${mobileDragState.x}px`}
			style:--drag-y={`${mobileDragState.y}px`}
		>
			<span class="w-kicker">{mobileMove.kind === 'folder' ? $_('cch.folder') : $_('settings.tabs.server')}</span>
			<strong>{mobileMove.label}</strong>
		</div>
	{/if}
</section>
