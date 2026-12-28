<script lang="ts">
	import { createEventDispatcher, tick, type ComponentType } from 'svelte';
	import { _ } from '$lib/i18n';
	import type { WorkspacePanelManifest } from '$lib/workspacePanels';
	import type { Channel } from '$lib/socket-types';
	import UserListTab from './UserListTab.svelte';
	import AddonFallbackPanel from './AddonFallbackPanel.svelte';
	import Icon from './ui/Icon.svelte';
	import LoadLine from './ui/LoadLine.svelte';
	import Notice from './ui/Notice.svelte';
	import { hostPanel } from '$lib/windowing/panelLeave';
	import { arrivedPanel, loadPanel, panelLoaders, panelProps } from '$lib/panelLoaders';
	import { channels, currentChannel } from '$lib/socket';
	import { openChannel } from '$lib/channelNavigation';
	import { channelIdOfPanel } from '$lib/channelDockPanels';
	import {
		choosePanelChannel,
		panelChannelChoice,
		panelChannelPicking,
		resolvePanelChannel,
		showPanelChannelPicker
	} from '$lib/workspacePanels';

	export let panel: WorkspacePanelManifest;
	hostPanel(() => panel.id);

	// The panel's own code arrives when it is first shown (see panelLoaders). `view` is always the
	// component of `viewKind`, so a slow download never lands in a panel that has moved on.
	let view: ComponentType | null = null;
	let viewKind = '';
	let failed = false;
	$: if (panel.component !== viewKind) void show(panel.component);

	async function show(kind: string): Promise<void> {
		viewKind = kind;
		failed = false;
		view = arrivedPanel(kind) as ComponentType | null;
		if (view || !(kind in panelLoaders)) return;
		try {
			const loaded = (await loadPanel(kind)) as ComponentType;
			if (viewKind === kind) view = loaded;
		} catch (error) {
			console.error(`[panel] ${kind} could not be loaded`, error);
			if (viewKind === kind) failed = true;
		}
	}

	// Wiki and Forum companions (§8.4): with one channel of the kind, open it directly; with
	// several, a picker of 40px rows with the real kind glyphs. The choice lives in a store so the
	// frame's "Open in center stage" opens the same channel and a re-mounted panel keeps it.
	$: wikiChannels = $channels.filter((ch) => ch.type === 'wiki');
	$: forumChannels = $channels.filter((ch) => ch.type === 'forum');
	$: wikiPanelChannelId = resolvePanelChannel($panelChannelChoice.wiki, wikiChannels, $currentChannel, $panelChannelPicking.wiki);
	$: forumPanelChannelId = resolvePanelChannel($panelChannelChoice.forum, forumChannels, $currentChannel, $panelChannelPicking.forum);
	// Latch what the panel shows (the stage's channel, the only one, or a replacement for a channel
	// that is gone), so moving around the stage does not change what it reads. "All wikis" asks for
	// the picker: it resolves to null and nothing is latched until the person chooses.
	$: if (panel.component === 'wiki' && wikiPanelChannelId && wikiPanelChannelId !== $panelChannelChoice.wiki) choosePanelChannel('wiki', wikiPanelChannelId);
	$: if (panel.component === 'forum' && forumPanelChannelId && forumPanelChannelId !== $panelChannelChoice.forum) choosePanelChannel('forum', forumPanelChannelId);
	$: wikiPanelChannel = wikiChannels.find((ch) => ch.id === wikiPanelChannelId) ?? null;
	$: forumPanelChannel = forumChannels.find((ch) => ch.id === forumPanelChannelId) ?? null;

	let companionEl: HTMLElement | null = null;

	// The control that was pressed goes away (list ⇄ channel), so focus moves to what replaced it.
	async function backToPicker(kind: 'wiki' | 'forum'): Promise<void> {
		showPanelChannelPicker(kind);
		await tick();
		companionEl?.querySelector<HTMLButtonElement>('.channel-picker-item')?.focus({ preventScroll: true });
	}

	async function pickChannel(kind: 'wiki' | 'forum', channelId: string): Promise<void> {
		choosePanelChannel(kind, channelId);
		await tick();
		companionEl?.querySelector<HTMLButtonElement>('.panel-channel-back')?.focus({ preventScroll: true });
	}

	const dispatch = createEventDispatcher<{
		openSettings: { paymentSurface?: 'connections' } | undefined;
	}>();
</script>

{#snippet waiting()}
	<!-- Nothing yet: the frame is already drawn, so a quick download shows no placeholder at all. -->
	{#if failed}
		<div class="panel-failed">
			<Notice title={$_('panel_host.failed')} text={$_('panel_host.failed_hint')} onretry={() => void show(panel.component)} />
		</div>
	{:else}
		<div class="panel-waiting"><LoadLine label={$_('panel_host.loading', { values: { panel: panel.label } })} /></div>
	{/if}
{/snippet}

{#snippet channelCompanion(kind: 'wiki' | 'forum', ofKind: Channel[], openId: string | null, open: Channel | null)}
	{@const glyph = kind === 'wiki' ? 'book' : 'forum'}
	{#if openId}
		<!-- Row B of the frame: what this companion is reading, and the way back to the list. -->
		<div class="w-panel__b panel-channel-bar">
			<span class="panel-channel-name">
				<Icon name={glyph} size={16} />
				<span class="panel-channel-label">{open?.name ?? panel.label}</span>
			</span>
			{#if ofKind.length > 1}
				<button type="button" class="w-btn w-btn--quiet w-btn--sm panel-channel-back" on:click={() => void backToPicker(kind)}>
					<Icon name="chevLeft" size={14} />
					{$_(`panel_host.${kind}_all`)}
				</button>
			{/if}
		</div>
		<div class="right-panel-embedded">
			{#if view}
				<svelte:component this={view} channelId={openId} draftSurface="panel" />
			{:else}
				{@render waiting()}
			{/if}
		</div>
	{:else if ofKind.length > 0}
		<div class="w-panel__b panel-channel-bar">
			<span class="panel-channel-hint">{$_(`panel_host.${kind}_choose`)}</span>
		</div>
		<ul class="channel-picker" aria-label={$_(`panel_host.${kind}_list`)}>
			{#each ofKind as ch (ch.id)}
				<li>
					<button type="button" class="channel-picker-item" on:click={() => void pickChannel(kind, ch.id)}>
						<Icon name={glyph} size={18} />
						<span class="channel-picker-name">{ch.name}</span>
					</button>
				</li>
			{/each}
		</ul>
	{:else}
		<div class="w-panel__b panel-channel-bar">
			<span class="panel-channel-hint">{$_(`panel_host.${kind}_about`)}</span>
		</div>
		<div class="channel-picker-empty">
			<Icon name={glyph} size={28} />
			<p class="channel-picker-empty-title">{$_(`panel_host.${kind}_none`)}</p>
			<p class="channel-picker-empty-text">{$_(`panel_host.${kind}_none_hint`)}</p>
		</div>
	{/if}
{/snippet}

{#if panel.component === 'users'}
	<UserListTab />
{:else if panel.component === 'wiki'}
	<div class="channel-companion" bind:this={companionEl}>
		{@render channelCompanion('wiki', wikiChannels, wikiPanelChannelId, wikiPanelChannel)}
	</div>
{:else if panel.component === 'forum'}
	<div class="channel-companion" bind:this={companionEl}>
		{@render channelCompanion('forum', forumChannels, forumPanelChannelId, forumPanelChannel)}
	</div>
{:else if panel.component === 'channel-chat'}
	<!-- A docked channel: the same Chat as center stage, told which channel it shows. -->
	{@const dockedChannelId = channelIdOfPanel(panel.id)}
	{#if dockedChannelId}
		<div class="channel-dock">
			{#if view}
				{#key dockedChannelId}
					<svelte:component this={view} channelId={dockedChannelId} surface="companion" on:openSettings={(event) => dispatch('openSettings', event.detail)} />
				{/key}
			{:else}
				{@render waiting()}
			{/if}
		</div>
	{/if}
{:else if panel.component === 'activity' && view}
	<!-- What it opens goes to the stage; this panel stays (openChannel closes it only on a phone). -->
	<svelte:component this={view} surface="companion"
		on:openDm={(event) => openChannel(event.detail.channelId)}
		on:openChannel={(event) => openChannel(event.detail.channelId)}
		on:settings={() => window.dispatchEvent(new CustomEvent('wabi:navigate', { detail: { view: 'settings', section: 'notifications' } }))} />
{:else if panel.component in panelLoaders}
	{#if view}
		<svelte:component this={view} {...panelProps(panel.component)} />
	{:else}
		{@render waiting()}
	{/if}
{:else}
	<AddonFallbackPanel {panel} />
{/if}

<style>
	.panel-waiting { position: relative; height: 2px; }
	.panel-failed { padding: 16px var(--w-gutter, 16px); }
	.channel-companion { display: flex; flex-direction: column; min-height: 0; }
	.channel-dock { display: flex; flex-direction: column; flex: 1 1 auto; height: 100%; min-height: 0; overflow: hidden; }
	.right-panel-embedded { flex: 1; min-height: 0; overflow: auto; }
	/* Row B: the channel the companion reads (a place name, so serif would compete with the
	   frame title; it is the label face) and the quiet way back to the list. */
	.panel-channel-bar { justify-content: space-between; }
	.panel-channel-name { display: inline-flex; align-items: center; gap: 8px; min-width: 0; color: var(--w-text); font: var(--w-t-label); }
	.panel-channel-name :global(svg) { flex: none; color: var(--w-sig); }
	.panel-channel-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.panel-channel-back { flex: none; color: var(--w-mute); }
	.panel-channel-hint { color: var(--w-faint); font: var(--w-t-small); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	/* Picker: 40px rows with the kind glyph, the sidebar's selection grammar. */
	.channel-picker { display: flex; flex-direction: column; gap: 1px; margin: 0; padding: 8px 0 16px; list-style: none; overflow-y: auto; }
	.channel-picker-item {
		display: grid;
		grid-template-columns: 20px minmax(0, 1fr);
		align-items: center;
		column-gap: 10px;
		box-sizing: border-box;
		width: calc(100% - 16px);
		height: 40px;
		margin: 0 8px;
		padding: 0 12px;
		border: 0;
		border-radius: var(--radius-md);
		background: transparent;
		color: var(--w-mute);
		font: var(--w-t-ui);
		text-align: left;
		cursor: pointer;
		transition: background-color var(--w-dur-1) var(--w-ease), color var(--w-dur-1) var(--w-ease);
	}
	.channel-picker-item :global(svg) { justify-self: center; color: var(--w-faint); }
	.channel-picker-item:hover { background: color-mix(in srgb, var(--w-raise) 70%, transparent); color: var(--w-text); }
	.channel-picker-item:hover :global(svg) { color: var(--w-mute); }
	.channel-picker-item:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	:global(:root[data-char='contrast']) .channel-picker-item:hover { background: transparent; box-shadow: inset 0 0 0 1px var(--w-line-strong); }
	.channel-picker-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	/* Empty (§7.16): left-aligned glyph, serif title, one sentence; no box. */
	.channel-picker-empty { padding: 32px 20px; color: var(--w-faint); }
	.channel-picker-empty-title { margin: 12px 0 0; color: var(--w-text); font: 600 calc(20px * var(--w-fs)) / calc(26px * var(--w-fs)) var(--w-serif); }
	.channel-picker-empty-text { margin: 6px 0 0; color: var(--w-mute); font: var(--w-t-ui); text-wrap: pretty; }
	.right-panel-embedded :global(.forum-body) {
		display: flex;
		flex-direction: column;
		overflow-y: auto;
	}
	.right-panel-embedded :global(.forum-category-pane) {
		max-height: 180px;
		border-right: 0;
		border-bottom: var(--w-bw) solid var(--w-line);
		flex-shrink: 0;
	}
	.right-panel-embedded :global(.forum-reading-pane) {
		overflow: visible;
	}
</style>
