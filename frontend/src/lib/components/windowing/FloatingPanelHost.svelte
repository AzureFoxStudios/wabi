<!--
	Companion panels in windows of their own over the page (layoutStoreRightPanel's floatPanel and
	dockPanel move them there and back). Nothing is loaded until the first one opens. Phones show
	every panel as a sheet, so none float there; they come back when the window is wide again.
-->
<script lang="ts">
	import { isMobile } from '$lib/layoutStoreStates';
	import { dropTarget, floatingPanels, frontPanelId } from '$lib/windowing/floatingPanelStore';
	import { canAccessWorkspacePanel, workspacePanelRegistry } from '$lib/workspacePanels';
	import { currentUser } from '$lib/socket';

	let { onopensettings }: { onopensettings?: (detail: { paymentSurface?: 'connections' } | undefined) => void } = $props();

	// A panel with no manifest right now (its channel or add-on is not here, or this account may no
	// longer open it) keeps its saved place and simply is not drawn.
	const shown = $derived(
		$isMobile ? [] : $floatingPanels.flatMap((panel) => {
			const manifest = $workspacePanelRegistry[panel.id];
			return manifest && canAccessWorkspacePanel(manifest, $currentUser) ? [{ panel, manifest }] : [];
		})
	);
	let Frame = $state<typeof import('./FloatingPanel.svelte').default | null>(null);
	$effect(() => {
		if (shown.length && !Frame) void import('./FloatingPanel.svelte').then((module) => (Frame = module.default));
	});
</script>

{#if shown.length || $dropTarget}
	<div class="float-layer">
		{#if Frame}
			{#each shown as { panel, manifest } (panel.id)}
				<Frame {panel} {manifest} front={$frontPanelId === panel.id} {onopensettings} />
			{/each}
		{/if}
		{#if $dropTarget}
			{@const { rect, kind } = $dropTarget}
			<div class="float-target" data-kind={kind} style:left="{rect.x}px" style:top="{rect.y}px" style:width="{rect.width}px" style:height="{rect.height}px" aria-hidden="true"></div>
		{/if}
	</div>
{/if}
