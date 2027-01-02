<!--
	The desktop app's window chrome: the Wabi menu on the left, the window controls on the right, and
	between them nothing but room to drag. Flat, on the page's own colour, with one hairline under it;
	the community's name belongs to the sidebar masthead below, so it is not said twice.
	Class names and the English labels are read by scripts/desktop-shell-native-smoke.mjs.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount, tick, type Component } from 'svelte';
	import { isDesktopTauri } from '$lib/tauri-platform';
	import { isDetachedWindow } from '$lib/detachedSession';
	import type { Window as NativeWindow } from '@tauri-apps/api/window';
	import { brandName } from '$lib/branding';
	import { openSavedServer, savedServers } from '$lib/savedServers';
	import { desktopServerRailPinned, recentSavedServers } from '$lib/serverNavigationPreference';
	import {
		MAX_ZOOM, MIN_ZOOM, checkForUpdate, desktopAction, desktopShell, focusLeftMenu, installUpdate,
		loadDesktopShell, reportDesktopError, setQuitOnClose, updateBusy, type DesktopAction
	} from '$lib/desktopShell';
	import Icon from './ui/Icon.svelte';
	import './DesktopTitlebar.css';

	let visible = $state(false);
	let maximized = $state(false);
	let focused = $state(true);
	let menuOpen = $state(false);
	let menuButton = $state<HTMLButtonElement>();
	let menu = $state<HTMLDivElement>();
	/** The saved-server list for pages that have no community shell of their own to show it in. */
	let ServerList = $state<Component<{ dockSide?: 'left' | 'right'; joinOrCreate?: number }, any> | null>(null);
	let serverListOpen = $state(false);
	let serverListAsked = $state(0);
	const recentServers = $derived(recentSavedServers($savedServers));
	const update = $derived($desktopShell.update);
	const mac = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform);
	const modifier = mac ? '⌘' : 'Ctrl ';
	let native: NativeWindow | undefined;
	let controlBusy = false;
	const resizeDirections = ['North', 'NorthEast', 'East', 'SouthEast', 'South', 'SouthWest', 'West', 'NorthWest'] as const;

	function resize(event: PointerEvent, direction: typeof resizeDirections[number]) {
		if (event.button !== 0 || !native) return;
		event.preventDefault();
		void native.startResizeDragging(direction).catch(reportDesktopError);
	}

	async function windowAction(action: 'minimize' | 'maximize' | 'close') {
		if (!native || controlBusy) return;
		controlBusy = true;
		try {
			if (action === 'minimize') await native.minimize();
			else if (action === 'close') await native.close();
			else { await native.toggleMaximize(); maximized = await native.isMaximized(); }
		} catch (error) { reportDesktopError(error); }
		finally { controlBusy = false; }
	}
	async function readWindow() {
		if (!native) return;
		maximized = await native.isMaximized();
		const fullscreen = await native.isFullscreen();
		desktopShell.update((state) => ({ ...state, fullscreen }));
	}
	async function action(name: DesktopAction, keepOpen = false) {
		if (!keepOpen) closeMenu();
		await desktopAction(name);
		await readWindow().catch(reportDesktopError);
	}
	function closeMenu(restoreFocus = true) {
		menuOpen = false;
		if (restoreFocus) menuButton?.focus();
	}
	async function openServerList() {
		closeMenu(false);
		// The community shell shows its own list and says so. Signed out, hosting, joining or in
		// Server Center nothing answers, and the list opens here instead.
		if (!window.dispatchEvent(new Event('wabi:open-server-switcher', { cancelable: true }))) return;
		try {
			ServerList ??= (await import('./ServerSwitcherPanel.svelte')).default as unknown as typeof ServerList;
			serverListAsked += 1;
			serverListOpen = true;
		} catch (error) { reportDesktopError(error); }
	}
	async function toggleMenu() {
		if (menuOpen) { closeMenu(); return; }
		serverListOpen = false;
		menuOpen = true;
		await tick();
		menu?.querySelector<HTMLButtonElement>('button')?.focus();
	}
	function menuKeys(event: KeyboardEvent) {
		if (!menu) return;
		const buttons = [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
		const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
		let next: number | undefined;
		if (event.key === 'ArrowDown') next = (index + 1) % buttons.length;
		if (event.key === 'ArrowUp') next = (index - 1 + buttons.length) % buttons.length;
		if (event.key === 'Home') next = 0;
		if (event.key === 'End') next = buttons.length - 1;
		if (next !== undefined) { event.preventDefault(); buttons[next]?.focus(); }
		if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(); }
	}
	onMount(() => {
		// A panel's own window keeps the system's title bar.
		if (!isDesktopTauri() || isDetachedWindow()) return;
		let disposed = false;
		const cleanup: Array<() => void> = [];
		const register = async (promise: Promise<() => void>) => {
			const off = await promise;
			if (disposed) off(); else cleanup.push(off);
		};
		void (async () => {
			try {
				const { getCurrentWindow } = await import('@tauri-apps/api/window');
				native = getCurrentWindow();
				if (disposed || native.label !== 'main') return;
				await loadDesktopShell();
				maximized = await native.isMaximized();
				focused = await native.isFocused();
				await register(native.onResized(() => void readWindow().catch(reportDesktopError)));
				await register(native.onFocusChanged(({ payload }) => { focused = payload; if (!payload) closeMenu(false); }));
				if (disposed) return;
				visible = true;
				document.documentElement.dataset.desktopShell = 'true';
				await tick();
				// Leave native chrome in place if the custom surface cannot initialize.
				if (!disposed) await native.setDecorations(false);
			} catch (error) { reportDesktopError(error); console.warn('Custom titlebar could not initialize:', error); }
		})();
		const outside = (event: PointerEvent) => {
			if (menuOpen && !menu?.contains(event.target as Node) && !menuButton?.contains(event.target as Node)) closeMenu(false);
		};
		const shortcuts = (event: KeyboardEvent) => {
			if (!visible || event.defaultPrevented || event.altKey) return;
			const command = event.ctrlKey || event.metaKey;
			const key = event.key.toLowerCase();
			const name: DesktopAction | null = event.key === 'F11' ? 'fullscreen' : !command ? null :
				key === ',' ? 'settings' : key === 'q' ? 'quit' : key === 'm' ? 'minimize' :
				key === '+' || key === '=' ? 'zoom-in' : key === '-' ? 'zoom-out' : key === '0' ? 'zoom-reset' : null;
			if (command && key === 'w') { event.preventDefault(); void windowAction('close'); }
			if (name) { event.preventDefault(); void action(name); }
			if (event.key === 'Escape' && menuOpen) closeMenu();
		};
		document.addEventListener('pointerdown', outside);
		window.addEventListener('keydown', shortcuts);
		return () => {
			disposed = true;
			cleanup.forEach(off => off());
			document.removeEventListener('pointerdown', outside);
			window.removeEventListener('keydown', shortcuts);
			delete document.documentElement.dataset.desktopShell;
			// Between the app and an invitation the next title bar is there in a moment. Without the wait the
			// window would get the system's bar for that moment and jump.
			const left = native;
			if (left?.label === 'main') setTimeout(() => { if (!document.documentElement.dataset.desktopShell) void left.setDecorations(true).catch(() => {}); }, 2000);
		};
	});
</script>

{#if visible}
	{#if !maximized && !$desktopShell.fullscreen}
		{#each resizeDirections as direction}
			<div class="desktop-resize-edge" data-direction={direction} aria-hidden="true" onpointerdown={(event) => resize(event, direction)}></div>
		{/each}
	{/if}
	<header class="desktop-titlebar" class:unfocused={!focused} aria-label={$_('titlebar.window_label')}>
		<button class="desktop-brand" bind:this={menuButton} aria-label={$_('titlebar.menu_label')} aria-haspopup="dialog" aria-expanded={menuOpen} aria-controls="desktop-app-menu" onclick={toggleMenu}>
			<span class="desktop-mark" aria-hidden="true"></span>
			<span class="desktop-wordmark">{brandName}</span>
			<Icon name="chevDown" size={14} />
		</button>
		<div class="desktop-drag" data-tauri-drag-region aria-hidden="true"></div>
		<div class="desktop-window-controls" role="group" aria-label={$_('titlebar.window_controls')}>
			<button aria-label={$_('titlebar.minimize')} title={$_('titlebar.minimize_short')} onclick={() => windowAction('minimize')}><Icon name="minus" size={16} /></button>
			<button aria-label={maximized ? $_('titlebar.restore_window') : $_('titlebar.maximize_window')} title={maximized ? $_('titlebar.restore') : $_('titlebar.maximize')} onclick={() => windowAction('maximize')}><Icon name={maximized ? 'windowRestore' : 'windowMax'} size={16} /></button>
			<button class="desktop-close" aria-label={$desktopShell.quitOnClose ? $_('titlebar.close_quit_label') : $_('titlebar.close_background_label')} title={$desktopShell.quitOnClose ? $_('titlebar.close_quit_title') : $_('titlebar.close_background_title')} onclick={() => windowAction('close')}><Icon name="x" size={16} /></button>
		</div>
	</header>
	{#if menuOpen}
		<div id="desktop-app-menu" class="desktop-app-menu w-menu" role="dialog" aria-label={$_('titlebar.menu_label')} tabindex="-1" bind:this={menu} onkeydown={menuKeys} onfocusout={(event) => { if (focusLeftMenu(event.relatedTarget, menu, menuButton)) closeMenu(false); }}>
			<span class="w-menu__kicker">{$_('shell.you.servers')}</span>
			{#each recentServers as server (server.url)}
				<button class="desktop-menu-item w-menu__item" aria-current={server.isActive ? 'true' : undefined} title={server.url} onclick={() => { closeMenu(false); openSavedServer(server); }}>
					<span class="w-menu__icon desktop-menu-mark" class:is-current={server.isActive} aria-hidden="true"></span>
					<span class="w-menu__label">{server.effectiveName}</span>
					{#if server.isActive}<span class="w-menu__hint">{$_('titlebar.current')}</span>{/if}
				</button>
			{/each}
			<button class="desktop-menu-item w-menu__item" onclick={openServerList}><Icon name="server" size={16} /><span class="w-menu__label">{$_('titlebar.all_servers')}</span></button>
			<button class="desktop-menu-item w-menu__item" aria-pressed={$desktopServerRailPinned} onclick={() => desktopServerRailPinned.update((pinned) => !pinned)}><Icon name="pin" size={16} /><span class="w-menu__label">{$_('titlebar.pin_rail')}</span>{#if $desktopServerRailPinned}<Icon name="check" size={16} class="w-menu__check" />{/if}</button>
			<hr />
			<button class="desktop-menu-item w-menu__item" onclick={() => action('settings')}><Icon name="gear" size={16} /><span class="w-menu__label">{$_('settings.title')}</span><kbd class="w-menu__key">{modifier},</kbd></button>
			<button class="desktop-menu-item w-menu__item" onclick={() => action('fullscreen')}><Icon name="expand" size={16} /><span class="w-menu__label">{$desktopShell.fullscreen ? $_('titlebar.leave_fullscreen') : $_('lore_viewer.fullscreen')}</span><kbd class="w-menu__key">F11</kbd></button>
			<div class="desktop-zoom-row">
				<Icon name="search" size={16} />
				<span class="w-menu__label">{$_('titlebar.zoom')}</span>
				<button class="w-ibtn w-ibtn--sm" aria-label={$_('messages.viewer.zoom_out')} disabled={$desktopShell.zoom <= MIN_ZOOM} onclick={() => action('zoom-out', true)}><Icon name="minus" size={16} /></button>
				<button class="desktop-zoom-value" aria-label={$_('messages.viewer.reset_zoom')} title={$_('messages.viewer.reset_zoom')} onclick={() => action('zoom-reset', true)}>{Math.round($desktopShell.zoom * 100)}%</button>
				<button class="w-ibtn w-ibtn--sm" aria-label={$_('messages.viewer.zoom_in')} disabled={$desktopShell.zoom >= MAX_ZOOM} onclick={() => action('zoom-in', true)}><Icon name="plus" size={16} /></button>
			</div>
			<hr />
			{#if 'version' in update && update.version}
				<button class="desktop-menu-item w-menu__item" disabled={updateBusy(update)} onclick={installUpdate}><Icon name="download" size={16} /><span class="w-menu__label">{$_('titlebar.install_version', { values: { version: update.version } })}</span></button>
			{:else}
				<button class="desktop-menu-item w-menu__item" disabled={updateBusy(update)} onclick={checkForUpdate}><Icon name="refresh" size={16} /><span class="w-menu__label">{$_('titlebar.check_updates')}</span></button>
			{/if}
			{#if update.kind !== 'idle'}
				<p class="desktop-menu-note" role="status">
					{#if update.kind === 'checking'}{$_('titlebar.checking')}
					{:else if update.kind === 'current'}{$_('titlebar.up_to_date')}
					{:else if update.kind === 'available'}{$_('titlebar.version_available', { values: { version: update.version } })}
					{:else if update.kind === 'downloading'}{$_('titlebar.downloading', { values: { version: update.version } })}
					{:else}{update.reason}{/if}
				</p>
			{/if}
			<button class="desktop-menu-item w-menu__item" onclick={() => action('logs')}><Icon name="folder" size={16} /><span class="w-menu__label">{$_('titlebar.open_logs')}</span></button>
			<button class="desktop-menu-item w-menu__item" onclick={() => action('about')}><Icon name="info" size={16} /><span class="w-menu__label">{$_('titlebar.about')}</span><span class="w-menu__hint">{$desktopShell.version}</span></button>
			<hr />
			<button class="desktop-menu-item w-menu__item" aria-pressed={$desktopShell.quitOnClose} onclick={() => setQuitOnClose(!$desktopShell.quitOnClose)}><span class="w-menu__label">{$_('titlebar.quit_when_closed')}</span>{#if $desktopShell.quitOnClose}<Icon name="check" size={16} class="w-menu__check" />{/if}</button>
			<button class="desktop-menu-item w-menu__item w-menu__item--danger" onclick={() => action('quit')}><Icon name="logout" size={16} /><span class="w-menu__label">{$_('titlebar.quit')}</span><kbd class="w-menu__key">{modifier}Q</kbd></button>
			<p class="desktop-menu-note">{$desktopShell.quitOnClose ? $_('titlebar.note_quit') : $_('titlebar.note_keep')} {$_('titlebar.note_hosted')}</p>
		</div>
	{/if}
	{#if serverListOpen && ServerList}
		<!-- Pointer-only affordance: Escape and the list's own close button cover the keyboard. -->
		<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
		<div class="desktop-server-scrim" onclick={() => (serverListOpen = false)}></div>
		<div class="server-switcher-overlay desktop-server-list">
			<ServerList dockSide="left" joinOrCreate={serverListAsked} on:close={() => (serverListOpen = false)} />
		</div>
	{/if}
	{#if $desktopShell.error}
		<div class="desktop-shell-error w-notice" role="alert">
			<Icon name="alert" size={16} />
			<p class="w-notice__title">{$desktopShell.error}</p>
			<button class="w-ibtn w-ibtn--sm" aria-label={$_('titlebar.dismiss_error')} onclick={() => reportDesktopError('')}><Icon name="x" size={16} /></button>
		</div>
	{/if}
{/if}
