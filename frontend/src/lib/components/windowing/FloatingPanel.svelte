<!--
	One floating companion panel: the dock's frame in a window. The header moves it (drag, or arrow
	keys on its title), every edge resizes it, a double click fills the page and back, and dropping it
	on the panel rail docks it again. It is a region of the page, not a dialog: the page stays usable.
-->
<script lang="ts">
	import { leavePanel } from '$lib/windowing/panelLeave';
	import { untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { canOpenInWindow, openPanelWindow } from '$lib/detachedPanels';
	import { dockPanel } from '$lib/layoutStoreRightPanel';
	import { canOpenInStage, panelCount, sendPanelToStage } from '$lib/panelStage';
	import { closeFloating, focusRequest, raiseFloating, restoreFloating, snapFloating } from '$lib/windowing/floatingPanelStore';
	import { nudgePanel, startPanelDrag, startPanelResize } from '$lib/windowing/panelDrag';
	import type { FloatingPanel } from '$lib/windowing/types';
	import type { WorkspacePanelManifest } from '$lib/workspacePanels';
	import WorkspacePanelHost from '../WorkspacePanelHost.svelte';
	import WorkspacePanelIcon from '../WorkspacePanelIcon.svelte';
	import Icon from '../ui/Icon.svelte';
	import type { IconName } from '../ui/icons';
	import Tooltip from '../ui/Tooltip.svelte';
	import '../RightPanel.css';

	interface Props {
		panel: FloatingPanel;
		manifest: WorkspacePanelManifest;
		front: boolean;
		onopensettings?: (detail: { paymentSurface?: 'connections' } | undefined) => void;
	}
	let { panel, manifest, front, onopensettings }: Props = $props();

	const uid = $props.id();
	const EDGES = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'] as const;
	const count = $derived($panelCount(manifest));
	let handle = $state<HTMLButtonElement | null>(null);

	// Asked for by name (its rail stub, a link that opens this panel): the keyboard goes there too.
	$effect(() => {
		if ($focusRequest?.id === panel.id) untrack(() => handle?.focus({ preventScroll: true }));
	});

	function grab(event: PointerEvent): void {
		if ((event.target as Element).closest('.w-panel__acts')) return;
		startPanelDrag(panel.id, event, null);
	}
	function toggleFill(event: MouseEvent): void {
		if ((event.target as Element).closest('.w-panel__acts')) return;
		if (panel.snapped) restoreFloating(panel.id);
		else snapFloating(panel.id, 'maximize');
	}
	function toStage(): void {
		if (sendPanelToStage(manifest)) closeFloating(panel.id);
	}
</script>

{#snippet action(label: string, icon: IconName, onclick: () => void)}
	<Tooltip text={label} placement="bottom">
		<button type="button" class="w-ibtn w-ibtn--sm" aria-label={label} {onclick}><Icon name={icon} /></button>
	</Tooltip>
{/snippet}

<section
	class="float"
	class:is-front={front}
	class:is-snapped={Boolean(panel.snapped)}
	class:has-toolbar={manifest.ownsToolbar && manifest.component !== 'channel-chat'}
	aria-labelledby="{uid}-title"
	data-panel-id={panel.id}
	style:left="{panel.rect.x}px"
	style:top="{panel.rect.y}px"
	style:width="{panel.rect.width}px"
	style:height="{panel.rect.height}px"
	style:z-index={panel.z}
	onpointerdowncapture={() => raiseFloating(panel.id)}
	onfocusin={() => raiseFloating(panel.id)}
>
	<!-- svelte-ignore a11y_no_static_element_interactions (the title button carries the keyboard) -->
	<header class="float__head" onpointerdown={grab} ondblclick={toggleFill}>
		<h2 class="float__title">
			<button type="button" class="float__handle" bind:this={handle} aria-describedby="{uid}-hint" onkeydown={(event) => nudgePanel(panel.id, event)}>
				<WorkspacePanelIcon icon={manifest.icon} />
				<span class="w-panel__name" id="{uid}-title">{manifest.label}</span>
				{#if count}<span class="w-panel__count">{count}</span>{/if}
			</button>
		</h2>
		<span id="{uid}-hint" hidden>{$_('panels.move_hint')}</span>
		{#if manifest.locality}<span class="w-tag w-panel__tag">{manifest.locality}</span>{/if}
		<div class="w-panel__acts">
			{#if $canOpenInStage(manifest)}{@render action($_('panels.open_in_stage'), 'expand', toStage)}{/if}
			{#if canOpenInWindow(manifest)}{@render action($_('panels.window'), 'externalLink', () => void openPanelWindow(panel.id))}{/if}
			{@render action($_('panels.dock'), 'sidebarRight', () => dockPanel(panel.id))}
			{@render action($_('panels.close_named', { values: { label: manifest.label } }), 'x', () => leavePanel(panel.id, () => closeFloating(panel.id)))}
		</div>
	</header>
	<div class="right-panel float__body">
		<div class="panel-stack-content">
			<WorkspacePanelHost panel={manifest} on:openSettings={(event) => onopensettings?.(event.detail)} />
		</div>
	</div>
	{#if !panel.snapped}
		{#each EDGES as edge (edge)}
			<div class="float__edge" data-edge={edge} aria-hidden="true" onpointerdown={(event) => startPanelResize(panel.id, event, edge)}></div>
		{/each}
	{/if}
</section>
