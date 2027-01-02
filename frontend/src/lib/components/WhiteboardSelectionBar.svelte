<script lang="ts">
	import { _ } from '$lib/i18n';
	import { activeTool, selection } from '$lib/whiteboard/boardStore';
	import Icon from './ui/Icon.svelte';

	// What Ctrl+C, Ctrl+V and Delete do, for a hand without a keyboard.
	let { readOnly, oncopy, onpaste, ondelete }: { readOnly: boolean; oncopy: () => void; onpaste: () => void; ondelete: () => void } = $props();
	const some = $derived($selection.size > 0);
</script>

{#if $activeTool === 'select' && (some || !readOnly)}
	<div class="selection-bar" role="group" aria-label={$_('wb.selected')} data-wb-action="selection">
		<button type="button" class="w-ibtn" disabled={!some} onclick={oncopy} title={$_('wb.copy')} aria-label={$_('wb.copy')}><Icon name="copy" size={18} /></button>
		{#if !readOnly}
			<button type="button" class="w-ibtn" onclick={onpaste} title={$_('wb.paste')} aria-label={$_('wb.paste')}><Icon name="clipboard" size={18} /></button>
			<button type="button" class="w-ibtn" disabled={!some} onclick={ondelete} title={$_('wb.delete')} aria-label={$_('wb.delete')}><Icon name="trash" size={18} /></button>
		{/if}
	</div>
{/if}

<style>
	.selection-bar {
		position: absolute;
		inset-block-end: 12px;
		inset-inline-start: 64px;
		z-index: 20;
		display: none;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-bg);
		user-select: none;
	}
	.selection-bar > :global(button) {
		min-width: 44px;
		min-height: 44px;
	}
	@media (any-pointer: coarse) {
		.selection-bar {
			display: flex;
		}
	}
	/* The bar of a flow map stands in the middle there. */
	@container wb (max-width: 900px) {
		:global(.has-flow) .selection-bar {
			inset-block-end: 68px;
		}
	}
	/* Across from the zoom, over the tools. The options of a tool lie where both stand. */
	@container wb (max-width: 560px) {
		.selection-bar,
		:global(.has-flow) .selection-bar {
			display: flex;
			inset-block-end: 68px;
			inset-inline-start: 8px;
		}
		:global(.whiteboard-stage:has(.wb-options)) .selection-bar {
			display: none;
		}
	}
</style>
