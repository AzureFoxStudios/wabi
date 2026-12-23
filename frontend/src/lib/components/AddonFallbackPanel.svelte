<script lang="ts">
	import { _ } from '$lib/i18n';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import type { WorkspacePanelManifest } from '$lib/workspacePanels';

	let { panel }: { panel: WorkspacePanelManifest } = $props();
</script>

<div class="addon-fallback">
	<EmptyState as="h3" icon="puzzle" title={panel.fallbackBehavior?.title || panel.label} text={panel.fallbackBehavior?.message || $_('addon_fallback.message')} />
	{#if panel.pluginId || panel.settingsRoute}
		<dl>
			{#if panel.pluginId}<dt>{$_('addon_fallback.plugin')}</dt><dd>{panel.pluginId}</dd>{/if}
			{#if panel.settingsRoute}<dt>{$_('addon_fallback.settings')}</dt><dd>{panel.settingsRoute}</dd>{/if}
		</dl>
	{/if}
</div>

<style>
	.addon-fallback {
		padding: 24px var(--w-gutter);
	}
	dl {
		display: grid;
		grid-template-columns: auto minmax(0, 1fr);
		gap: 4px 12px;
		margin: 16px 0 0;
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	dd {
		margin: 0;
		color: var(--w-text);
		font: var(--w-t-mono);
		overflow-wrap: anywhere;
	}
</style>
