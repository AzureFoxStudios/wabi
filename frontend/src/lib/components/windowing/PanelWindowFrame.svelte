<!--
	What a panel's own window shows: the dock's header, with the way back beside the page, and the panel.
	Drawn by the main window (panelPage.ts) or by a page of its own (/detached).
	In the app the main window gives it `bar`: the window has no frame of the system then, as the main one has
	none, and the header is its title bar. In a browser and on /detached the system's or the browser's is there.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { _ } from '$lib/i18n';
	import { channelIdOfPanel } from '$lib/channelDockPanelIds';
	import { channels } from '$lib/channelStore';
	import { brandName } from '$lib/branding';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';
	import WindowEdges from './WindowEdges.svelte';
	import WorkspacePanelHost from '$lib/components/WorkspacePanelHost.svelte';
	import WorkspacePanelIcon from '$lib/components/WorkspacePanelIcon.svelte';
	import { panelCount } from '$lib/panelStage';
	import { inPanelWindow } from '$lib/windowing/phoneHere';
	import type { OwnBar } from '$lib/windowing/panelPage';
	import { reportDesktopError } from '$lib/desktopShell';
	import { currentUser } from '$lib/presenceIdentity';
	import { canAccessWorkspacePanel, type WorkspacePanelManifest } from '$lib/workspacePanels';
	import '$lib/components/RightPanel.css';

	interface Props extends Record<string, unknown> { panel: WorkspacePanelManifest; page: Document; ready?: boolean; ondock: () => void; bar?: OwnBar; notice?: Snippet }
	let { panel, page, ready = true, ondock, bar, notice }: Props = $props();
	inPanelWindow();

	const channelId = $derived(channelIdOfPanel(panel.id));
	const channelName = $derived(channelId ? $channels.find((channel) => channel.id === channelId)?.name : null);
	const title = $derived(channelName ? `#${channelName}` : panel.label);
	const count = $derived($panelCount(panel));
	$effect(() => { page.title = `${title} · ${brandName}`; });

	let maximized = $state(false), focused = $state(true);
	/** What `data-tauri-drag-region` does in the main window. In this one Tauri would move the main window on Linux. */
	function hold(event: MouseEvent) {
		if (!bar || event.button !== 0 || (event.detail !== 1 && event.detail !== 2) || (event.target as Element).closest('button, a')) return;
		event.preventDefault();
		void (event.detail === 2 ? bar.native.toggleMaximize() : bar.native.startDragging()).catch(reportDesktopError);
	}
	/** The keys of the main window's title bar mean this window while somebody is in it. */
	function keys(event: KeyboardEvent) {
		if (!bar || event.defaultPrevented || event.altKey) return;
		const key = event.key === 'F11' ? 'full' : event.ctrlKey || event.metaKey ? event.key.toLowerCase() : '';
		if (key === 'w') bar.close();
		else if (key === 'm') void bar.native.minimize().catch(reportDesktopError);
		else if (key === 'full') void bar.native.toggleMaximize().catch(reportDesktopError);
		else return;
		event.preventDefault();
	}
	$effect(() => {
		const own = page.defaultView;
		if (!bar || !own) return;
		const { native } = bar;
		const look = (): void => { void native.isMaximized().then((now) => { maximized = now; }).catch(reportDesktopError); };
		const focus = (): void => { focused = page.hasFocus(); };
		look();
		focus();
		own.addEventListener('resize', look);
		for (const type of ['focus', 'blur']) own.addEventListener(type, focus);
		page.addEventListener('keydown', keys);
		return () => {
			own.removeEventListener('resize', look);
			for (const type of ['focus', 'blur']) own.removeEventListener(type, focus);
			page.removeEventListener('keydown', keys);
		};
	});
</script>

{#if bar && !maximized}<WindowEdges of={bar.native} />{/if}
<main class="detached" class:has-edge={bar && !maximized}>
	<!-- For the pointer only: the system moves windows with its own keys. -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<header class="detached__head" class:is-bar={bar} class:unfocused={!focused} class:has-toolbar={panel.ownsToolbar && panel.component !== 'channel-chat'} onmousedown={hold}>
		<h1 class="detached__title" title={panel.locality}>
			<WorkspacePanelIcon icon={panel.icon} />
			<span class="w-panel__name">{title}</span>
			{#if count}<span class="w-panel__count">{count}</span>{/if}
		</h1>
		{#if panel.locality}<span class="w-tag w-panel__tag">{panel.locality}</span>{/if}
		<div class="w-panel__acts">
			<Tooltip text={$_('panels.dock')} placement="bottom">
				<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('panels.dock')} onclick={ondock}><Icon name="sidebarRight" /></button>
			</Tooltip>
			{#if bar}
				<Tooltip text={$_('common.close')} placement="bottom">
					<button type="button" class="w-ibtn w-ibtn--sm detached__close" aria-label={$_('common.close')} onclick={bar.close}><Icon name="x" /></button>
				</Tooltip>
			{/if}
		</div>
	</header>
	{#if notice}<div class="detached__kept">{@render notice()}</div>{/if}
	{#if ready && !canAccessWorkspacePanel(panel, $currentUser)}
		<p class="detached__no" role="alert">{$_('detached.no_permission')}</p>
	{:else if ready}
		<div class="right-panel detached__body">
			<div class="panel-stack-content"><WorkspacePanelHost {panel} /></div>
		</div>
	{:else}
		<div class="w-loadline" role="status" aria-label={$_('detached.opening')}></div>
	{/if}
</main>

<style>
	.detached {
		display: flex;
		flex-direction: column;
		height: 100dvh;
		background: var(--w-bg2);
		color: var(--w-text);
		font-family: var(--w-sans);
	}
	.detached__head {
		flex: none;
		display: flex;
		align-items: center;
		gap: 8px;
		box-sizing: border-box;
		height: 48px;
		padding: 0 12px 0 16px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	/* As the title bar: as high as the main window's (desktop-shell.css), so what stays below that one there
	   stays below this one here. It is over everything, a question too: the window can always be moved and closed. */
	header.detached__head.is-bar {
		position: relative;
		z-index: 2147483646;
		height: var(--desktop-titlebar-height);
		min-height: 0;
		padding-block: 0;
		padding-right: 6px;
		background: var(--w-bg2);
		cursor: default;
		user-select: none;
	}
	.is-bar .detached__title {
		font-size: calc(15px * var(--w-fs));
	}
	.is-bar .detached__close:hover {
		background: color-mix(in srgb, var(--w-danger) 16%, var(--w-bg));
		color: var(--w-danger);
	}
	.is-bar.unfocused .detached__title,
	.is-bar.unfocused .detached__title > :global(svg) {
		color: var(--w-mute);
	}
	/* Wabi over Wabi, and no frame of the system between them. */
	.has-edge::after {
		content: '';
		position: fixed;
		inset: 0;
		z-index: 2147483646;
		border: var(--w-bw) solid var(--w-line-strong);
		pointer-events: none;
	}
	/* A panel that starts with its own search row draws the rule under that row. */
	.detached__head.has-toolbar {
		border-bottom-color: transparent;
	}
	.detached__title {
		display: flex;
		align-items: center;
		gap: 10px;
		min-width: 0;
		margin: 0;
		font: var(--w-t-heading);
		white-space: nowrap;
	}
	.detached__title > :global(svg) {
		flex: none;
		width: 18px;
		height: 18px;
		color: var(--w-sig);
	}
	.detached__kept:not(:empty) {
		flex: none;
		padding: 0 12px 8px;
	}
	.detached__no {
		margin: auto;
		max-width: 40ch;
		padding: 24px;
		color: var(--w-mute);
		font: var(--w-t-ui);
	}
	.detached__body {
		flex: 1;
		height: auto;
		min-height: 0;
		background: transparent;
	}
	:global([data-panel-window] body) {
		margin: 0;
		overflow: hidden;
	}

	/* ---------- small windows ----------
	   A window goes down to 220 by 200 (SMALLEST in src-tauri/src/pop_out.rs). The messages and the
	   field keep their room there; what the rest says stays to be had, for a screen reader too. */

	/* One key for a message's buttons: the whole row of them would cover the message. Its menu has them all. */
	@media (max-width: 339.98px), (max-height: 359.98px) {
		.detached :global(.message-actions:not(.mobile-visible) > :not(.message-actions__more)) {
			display: none;
		}
	}
	/* Who can read this room is always written out. The sentence behind it moves into the popover that
	   the words open, before it costs a second line. */
	@media (max-width: 339.98px), (max-height: 359.98px) {
		.detached :global(.privacy-badge__sentence) {
			position: absolute;
			width: 1px;
			height: 1px;
			padding: 0;
			overflow: hidden;
			clip-path: inset(50%);
		}
	}
	@media (max-width: 339.98px) {
		.detached__head {
			gap: 6px;
			padding: 0 8px 0 12px;
		}
		.detached__title {
			gap: 8px;
		}
		/* "Only you · this device" under the title: beside it, neither could be read. */
		.detached__head:has(> :global(.w-panel__tag)) {
			flex-wrap: wrap;
			align-content: center;
			row-gap: 2px;
			height: auto;
			min-height: 48px;
			padding-block: 8px;
		}
		.detached__head > :global(.w-panel__tag) {
			order: 1;
			flex: 1 0 100%;
			max-width: none;
			height: auto;
			margin: 0;
			padding: 0;
			border: 0;
		}
		/* Two lines of title bar. */
		:global(:root[data-panel-window][data-desktop-shell='true']:has(.detached__head > .w-panel__tag)) {
			--desktop-titlebar-height: 54px;
		}
		/* The planner's filters share the width. */
		.detached :global(.task-panel .tp-filter) {
			flex: 1 1 100%;
			overflow-x: auto;
		}
		.detached :global(.task-panel .tp-filter > button) {
			flex: 1 0 auto;
			padding-inline: 4px;
		}
	}
	@media (max-height: 359.98px) {
		.detached__head {
			height: 34px;
		}
		:global(:root[data-panel-window][data-desktop-shell='true']:has(.detached__head > .w-panel__tag)) {
			--desktop-titlebar-height: 36px;
		}
		.detached__title {
			font-size: calc(15px * var(--w-fs));
		}
		.detached__head:has(> :global(.w-panel__tag)) {
			flex-wrap: nowrap;
			min-height: 0;
			padding-block: 0;
		}
		/* The title says it then. */
		.detached__head > :global(.w-panel__tag) {
			display: none;
		}
		/* Above the row, half of it would lie under the header. */
		.detached :global(.message-actions:not(.mobile-visible):not([data-place])) {
			top: 2px;
		}
		/* A day floating over the messages would cover a third of them. */
		.detached :global(.messages-pane .stream-float) {
			display: none;
		}
		.detached :global(.composer) {
			min-height: 0;
			padding-bottom: 4px;
		}
		.detached :global(.composer .composer__field) {
			min-height: 36px;
			padding-block: calc(3px - var(--w-bw));
			padding-inline: 12px 3px;
		}
		.detached :global(.composer .composer__input) {
			--composer-line-box: 30px;
		}
		/* Its height was written down in a higher window. */
		.detached :global(.composer .composer__input:placeholder-shown) {
			max-height: max(30px, calc(24px * var(--w-fs)));
		}
		.detached :global(.composer :is(.composer__tool, .composer__send)) {
			width: 30px;
			height: 30px;
		}
		.detached :global(.composer .composer__colophon) {
			margin-top: 0;
			padding-left: 12px;
		}
		.detached :global(.messages-pane .stream-jump) {
			bottom: 6px;
		}
		.detached :global(.messages-pane .stream-jump__btn) {
			height: 26px;
		}
	}
	/* Too small for both: how long messages are kept is a clock here, its words in the popover. */
	@media (max-width: 339.98px) and (max-height: 359.98px) {
		.detached :global(.composer .privacy-badge__kept) {
			padding: 0 4px;
		}
		.detached :global(.composer .privacy-badge__kept > span) {
			position: absolute;
			width: 1px;
			height: 1px;
			overflow: hidden;
			clip-path: inset(50%);
		}
	}
</style>
