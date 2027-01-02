<!--
	What a panel's own window shows: the dock's header, with the way back beside the page, and the panel.
	The system draws the window's frame. Drawn by the main window (panelPage.ts) or by a page of its own (/detached).
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { _ } from '$lib/i18n';
	import { channelIdOfPanel } from '$lib/channelDockPanelIds';
	import { channels } from '$lib/channelStore';
	import { brandName } from '$lib/branding';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';
	import WorkspacePanelHost from '$lib/components/WorkspacePanelHost.svelte';
	import WorkspacePanelIcon from '$lib/components/WorkspacePanelIcon.svelte';
	import { panelCount } from '$lib/panelStage';
	import { inPanelWindow } from '$lib/windowing/phoneHere';
	import { currentUser } from '$lib/presenceIdentity';
	import { canAccessWorkspacePanel, type WorkspacePanelManifest } from '$lib/workspacePanels';
	import '$lib/components/RightPanel.css';

	interface Props extends Record<string, unknown> { panel: WorkspacePanelManifest; page: Document; ready?: boolean; ondock: () => void; notice?: Snippet }
	let { panel, page, ready = true, ondock, notice }: Props = $props();
	inPanelWindow();

	const channelId = $derived(channelIdOfPanel(panel.id));
	const channelName = $derived(channelId ? $channels.find((channel) => channel.id === channelId)?.name : null);
	const title = $derived(channelName ? `#${channelName}` : panel.label);
	const count = $derived($panelCount(panel));
	$effect(() => { page.title = `${title} · ${brandName}`; });
</script>

<main class="detached">
	<header class="detached__head" class:has-toolbar={panel.ownsToolbar && panel.component !== 'channel-chat'}>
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
