<!--
	Saved-servers rail (design contract §8.1): shown left of the sidebar only while more than one
	server is saved. Roles and kit only.

	- A tile is the server's icon, or its serif initial on a stamp in the server's own colour, with
	  its name under it. The server you are on takes the selection grammar: a --w-raise tile with
	  aria-current="page", its name in ink and a --w-sig ring round the stamp. Hover is the 70% raise
	  mix. Nothing moves or reshapes under the pointer.
	- The list starts at the top, like the stub rail across the window; there is no header band.
	- Unread followed channels show as an 8px ink dot on the stamp's corner with a ring in the rail's
	  colour; the count is in the tile's name and tooltip, never colour alone.
	- A folder is a 2×2 stamp grid. It opens the app's one menu beside the tile, with every server's
	  name. The list scrolls, so anything drawn inside it would be cut off at the rail's edge.
	- The foot band (80px, on the shared footer rule) holds Admin dashboard (a shield, so it is
	  never mistaken for the sidebar foot's Settings gear) and Add or switch servers.
	- The rail reports its rendered width (lib/serverSwitcherLayout.ts) so the switcher opens
	  beside it instead of over it.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { inkLogo } from '$lib/actions/inkLogo';
	import { createEventDispatcher, onDestroy } from 'svelte';
	import { desktopServerRailWidth } from '$lib/serverSwitcherLayout';
	import ContextMenu, { type MenuAnchor, type MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';
	import {
		centerPanelView,
		railDensity,
		railSide,
		railLayoutLoaded
	} from '$lib/layoutStoreStates';
	import { followUnreadCountsByServer } from '$lib/followingSnapshots';
	import { serverTint } from '$lib/serverTint';
	import { inkFor } from '$lib/theme/identity';
	import {
		createSavedServerFolder,
		moveSavedServerToFolder,
		reorderSavedServerRailItem,
		savedServerRailItems,
		staysOn,
		switchToSavedServer,
		reorderSavedServer,
		type SavedServerFolderView,
		type SavedServerRailItem,
		type SavedServerView
	} from '$lib/savedServers';
	import { loadRailLayout, persistRailLayout } from '$lib/railLayout';
	import { toast } from '$lib/toast';
	import { discordEngine, discordNews, discordOpen, discordThere, endDiscord, leaveDiscord, openDiscord, startAgainForDiscord, takeBackFromDiscord } from '$lib/discord/discordPage';

	type RailDropPosition = 'before' | 'after' | 'inside';

	const dispatch = createEventDispatcher<{
		manage: void;
	}>();

	// Load persisted rail chrome (density + side) from DB on mount
	$: if (!$railLayoutLoaded) {
		void loadRailLayout();
	}
	$: if ($railLayoutLoaded) {
		persistRailLayout();
	}
	$: $railDensity, $railSide, $railLayoutLoaded, void persistRailLayout;

	let draggedServerUrl: string | null = null;
	let draggedItemId: string | null = null;
	let draggedItemKind: 'server' | 'folder' | null = null;
	let dropTargetId: string | null = null;
	let dropPosition: RailDropPosition = 'before';
	let openFolderId: string | null = null;
	let folderAnchor: MenuAnchor | null = null;
	let brokenImageUrls = new Set<string>();
	let renderedWidth = 0;

	// The switcher sits beside the rail; a hidden rail takes no room.
	$: desktopServerRailWidth.set(renderedWidth);
	onDestroy(() => desktopServerRailWidth.set(0));

	$: openFolder =
		$savedServerRailItems.find(
			(item): item is Extract<SavedServerRailItem, { kind: 'folder' }> => item.kind === 'folder' && item.folder.id === openFolderId
		)?.folder ?? null;
	$: folderItems = (openFolder?.members ?? []).map((server): MenuEntry => {
		const unread = getServerUnreadCount(server.url, $followUnreadCountsByServer);
		return {
			id: server.url,
			label: server.effectiveName,
			keepCase: true,
			role: 'menuitemradio',
			checked: server.isActive,
			hint: unread > 0 ? $_('rail.unread', { values: { count: Math.floor(unread) } }) : undefined
		};
	});

	function avatarText(server: SavedServerView | null): string {
		const name = server?.effectiveName?.trim();
		return name ? name.charAt(0).toUpperCase() : '?';
	}

	function canRenderServerImage(url: string | null | undefined, failedUrls: ReadonlySet<string> = brokenImageUrls): boolean {
		return Boolean(url && !failedUrls.has(url));
	}

	function markImageBroken(url: string | null | undefined): void {
		if (!url || brokenImageUrls.has(url)) return;
		const next = new Set(brokenImageUrls);
		next.add(url);
		brokenImageUrls = next;
	}

	function folderPreviewMembers(folder: SavedServerFolderView): SavedServerView[] {
		return folder.members.slice(0, 4);
	}

	function getServerUnreadCount(serverUrl: string, counts: Record<string, number> = $followUnreadCountsByServer): number {
		return counts[serverUrl] || 0;
	}

	function getFolderUnreadCount(folder: SavedServerFolderView, counts: Record<string, number> = $followUnreadCountsByServer): number {
		return folder.members.reduce((sum, server) => sum + getServerUnreadCount(server.url, counts), 0);
	}

	/** The tile's name for tooltips and assistive tech: "Common Ground, current server, 3 unread". */
	function tileLabel(name: string, active: boolean, unread: number): string {
		const unreadText = unread > 0 ? $_('rail.unread', { values: { count: Math.floor(unread) } }) : '';
		return [name, active ? $_('rail.current_server') : '', unreadText].filter(Boolean).join(', ');
	}

	/** Beside the tile, its first row level with the tile's top. */
	function toggleFolder(folderId: string, tile: HTMLElement): void {
		if (openFolderId === folderId) {
			openFolderId = null;
			return;
		}
		const box = tile.getBoundingClientRect();
		const edge = $railSide === 'right' ? box.left - 10 : box.right + 10;
		folderAnchor = { left: edge, right: edge, top: box.top, bottom: box.top };
		openFolderId = folderId;
	}

	function clearDragState(): void {
		draggedServerUrl = null;
		draggedItemId = null;
		draggedItemKind = null;
		dropTargetId = null;
		dropPosition = 'before';
	}

	function handleDragStart(item: SavedServerRailItem, event: DragEvent): void {
		draggedItemId = item.id;
		draggedItemKind = item.kind;
		draggedServerUrl = item.kind === 'server' ? item.server.url : null;
		dropTargetId = item.id;
		dropPosition = item.kind === 'server' ? 'inside' : 'before';
		if (event.dataTransfer) {
			event.dataTransfer.effectAllowed = 'move';
			event.dataTransfer.setData('text/plain', item.id);
		}
	}

	function handleDragOver(item: SavedServerRailItem, event: DragEvent): void {
		if (!draggedItemId) return;
		if (item.id === draggedItemId) return;
		event.preventDefault();
		if (event.dataTransfer) {
			event.dataTransfer.dropEffect = 'move';
		}
		dropTargetId = item.id;

		const targetEl = event.currentTarget as HTMLElement | null;
		if (!targetEl) return;
		const rect = targetEl.getBoundingClientRect();
		const localY = event.clientY - rect.top;
		if (draggedItemKind === 'folder') {
			dropPosition = localY >= rect.height / 2 ? 'after' : 'before';
			return;
		}
		const innerBand = Math.min(14, rect.height * 0.26);
		if (localY > innerBand && localY < rect.height - innerBand) {
			dropPosition = 'inside';
			return;
		}
		dropPosition = localY >= rect.height / 2 ? 'after' : 'before';
	}

	function handleDrop(item: SavedServerRailItem, event: DragEvent): void {
		if (!draggedItemId) return;
		event.preventDefault();
		event.stopPropagation();
		if (item.id === draggedItemId) {
			clearDragState();
			return;
		}

		if (draggedItemKind === 'folder') {
			reorderSavedServerRailItem(draggedItemId, item.id, dropPosition === 'after' ? 'after' : 'before');
			clearDragState();
			return;
		}

		if (!draggedServerUrl) {
			clearDragState();
			return;
		}

		if (dropPosition === 'inside') {
			if (item.kind === 'server') {
				createSavedServerFolder(draggedServerUrl, item.server.url);
			} else {
				moveSavedServerToFolder(draggedServerUrl, item.folder.id);
			}
			clearDragState();
			return;
		}

		const targetUrl = dropPosition === 'before' ? item.firstUrl : item.lastUrl;
		reorderSavedServer(draggedServerUrl, targetUrl, dropPosition, null);
		clearDragState();
	}

	/** The server you are on opens the saved servers, or comes back from under Discord; any other one switches to it. */
	function handleServerSelect(server: SavedServerView): void {
		if (staysOn(server) && $discordOpen) leaveDiscord();
		else if (staysOn(server)) dispatch('manage');
		else switchToSavedServer(server.url);
	}

	let discordMenu: MenuAnchor | null = null;
	$: discordLabel = tileLabel('Discord', false, $discordNews.unread) + ($discordNews.dot && !$discordNews.unread ? `, ${$_('discord_page.unread')}` : '');
	function openDiscordMenu(event: MouseEvent): void {
		event.preventDefault();
		const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
		const edge = $railSide === 'right' ? box.left - 10 : box.right + 10;
		discordMenu = { left: edge, right: edge, top: box.top, bottom: box.top };
	}

	function handleFolderPick(url: string): void {
		const server = openFolder?.members.find((member) => member.url === url);
		openFolderId = null;
		if (server) handleServerSelect(server);
	}
</script>

{#snippet mark(server: SavedServerView, cell: boolean)}
	{#if canRenderServerImage(server.effectiveIconUrl, brokenImageUrls)}
		<img
			src={server.effectiveIconUrl}
			alt=""
			class={cell ? 'folder-grid-image' : 'server-avatar-image'}
			use:inkLogo
			on:error={() => markImageBroken(server.effectiveIconUrl)}
		/>
	{:else}
		<span class={cell ? 'folder-grid-initial' : 'server-avatar-fallback'} aria-hidden="true" style={$inkFor(serverTint(server))}>{avatarText(server)}</span>
	{/if}
{/snippet}

<aside class="server-rail" class:density-full={$railDensity === 'full'} class:density-icons-only={$railDensity === 'icons-only'} class:density-hidden={$railDensity === 'hidden'} class:rail-right={$railSide === 'right'} aria-label={$_('rail.saved_servers')} bind:offsetWidth={renderedWidth}>
	<div class="rail-list">
		{#each $savedServerRailItems as item (item.id)}
			{@const folder = item.kind === 'folder' ? item.folder : null}
			{@const name = item.kind === 'folder' ? item.folder.effectiveName : item.server.effectiveName}
			{@const active = !$discordOpen && (item.kind === 'folder' ? Boolean(item.folder.activeMember) : item.server.isActive)}
			{@const unread = item.kind === 'folder' ? getFolderUnreadCount(item.folder, $followUnreadCountsByServer) : getServerUnreadCount(item.server.url, $followUnreadCountsByServer)}
			{@const label = item.kind === 'folder' ? $_('rail.folder', { values: { name: tileLabel(name, active, unread) } }) : tileLabel(name, active, unread)}
			<Tooltip text={label} placement={$railSide === 'right' ? 'left' : 'right'} describe={false}>
				<button
					type="button"
					class="server-pill"
					class:folder-pill={folder !== null}
					class:active
					class:drag-target={dropTargetId === item.id && draggedServerUrl !== null}
					class:drop-before={dropTargetId === item.id && dropPosition === 'before'}
					class:drop-after={dropTargetId === item.id && dropPosition === 'after'}
					class:drop-inside={dropTargetId === item.id && dropPosition === 'inside'}
					aria-label={label}
					aria-current={active ? (folder ? 'true' : 'page') : undefined}
					aria-haspopup={folder ? 'menu' : undefined}
					aria-expanded={folder ? openFolderId === folder.id : undefined}
					draggable="true"
					on:click={(event) => (item.kind === 'folder' ? toggleFolder(item.folder.id, event.currentTarget) : handleServerSelect(item.server))}
					on:dragstart={(event) => handleDragStart(item, event)}
					on:dragover={(event) => handleDragOver(item, event)}
					on:drop={(event) => handleDrop(item, event)}
					on:dragend={clearDragState}
				>
					{#if item.kind === 'folder'}
						<span class="folder-grid" aria-hidden="true">
							{#each folderPreviewMembers(item.folder) as server (server.url)}
								<span class="folder-grid-cell">{@render mark(server, true)}</span>
							{/each}
						</span>
					{:else}
						<span class="server-mark">{@render mark(item.server, false)}</span>
					{/if}
					<span class="server-name" aria-hidden="true">{name}</span>
					{#if unread > 0}
						<span class="server-unread-dot" aria-hidden="true"></span>
					{/if}
				</button>
			</Tooltip>
		{/each}
	</div>

	{#if $discordThere}
		<!-- Discord is not a saved server, so it stands apart from them. A second press goes back. -->
		<div class="rail-apart">
			<Tooltip text={discordLabel} placement={$railSide === 'right' ? 'left' : 'right'} describe={false}>
				<button type="button" class="server-pill" class:active={$discordOpen} aria-label={discordLabel} aria-pressed={$discordOpen} on:click={() => ($discordOpen ? leaveDiscord() : openDiscord())} on:contextmenu={openDiscordMenu}>
					<span class="server-mark"><span class="server-avatar-fallback" aria-hidden="true">D</span></span>
					<span class="server-name" aria-hidden="true">Discord</span>
					{#if $discordNews.unread > 0}
						<span class="discord-count" aria-hidden="true">{$discordNews.unread > 99 ? '99+' : $discordNews.unread}</span>
					{:else if $discordNews.dot}
						<span class="server-unread-dot" aria-hidden="true"></span>
					{/if}
				</button>
			</Tooltip>
			{#if $discordNews.running}
				<!-- Always there to be found, also in the middle of a call. -->
				<button type="button" class="discord-end" aria-label={$_('discord_page.close')} title={$_('discord_page.close')} on:click={endDiscord}>
					<Icon name="x" size={12} /><span aria-hidden="true">{$_('common.close')}</span>
				</button>
			{/if}
		</div>
	{/if}

	<div class="rail-foot">
		<Tooltip text={$_('rail.admin_dashboard')} placement={$railSide === 'right' ? 'left' : 'right'}>
			<button type="button" class="w-ibtn rail-manage" aria-label={$_('rail.admin_dashboard')} on:click={() => centerPanelView.set('admin')}>
				<Icon name="shield" />
			</button>
		</Tooltip>
		<Tooltip text={$_('rail.add_or_switch')} placement={$railSide === 'right' ? 'left' : 'right'}>
			<button type="button" class="w-ibtn rail-manage" aria-label={$_('rail.add_or_switch')} on:click={() => dispatch('manage')}>
				<Icon name="plus" />
			</button>
		</Tooltip>
	</div>
</aside>

<ContextMenu
	open={openFolder !== null}
	items={folderItems}
	anchor={folderAnchor}
	gap={0}
	align={$railSide === 'right' ? 'end' : 'start'}
	ariaLabel={openFolder?.effectiveName ?? ''}
	headerLabel={openFolder?.effectiveName ?? null}
	onClose={() => (openFolderId = null)}
	onSelectItem={handleFolderPick}
/>

<ContextMenu
	open={discordMenu !== null}
	anchor={discordMenu}
	items={[
		{ id: $discordOpen ? 'back' : 'open', label: $_($discordOpen ? 'discord_page.back' : 'discord_page.open') },
		...($discordNews.allowed ? [{ id: 'take-back', label: $_('discord_page.take_back'), hint: $_('discord_page.take_back_ends') }] : []),
		{ id: 'end', label: $_('discord_page.close'), disabled: !$discordNews.running },
		...($discordEngine === 'chromium-after-restart' ? [{ id: 'through-x11', label: $_('discord_page.menu_better') }] : []),
		...($discordEngine === 'chromium-through-x11' ? [{ id: 'wayland', label: $_('discord_page.menu_wayland') }] : [])
	]}
	gap={0}
	align={$railSide === 'right' ? 'end' : 'start'}
	ariaLabel="Discord"
	onClose={() => (discordMenu = null)}
	onSelectItem={(id) => {
		discordMenu = null;
		if (id === 'end') endDiscord();
		else if (id === 'take-back') takeBackFromDiscord();
		else if (id === 'back') leaveDiscord();
		else if (id === 'through-x11' || id === 'wayland') void startAgainForDiscord(id === 'through-x11').catch(() => toast($_('discord_page.no_restart'), { tone: 'error' }));
		else openDiscord();
	}}
/>
