<!--
	The card at the foot of the street map: what was tapped, or what the map wants to know.
	Its buttons are given by the map; the card only lays them out.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';

	let { title, lines = [], height = $bindable(0), dots, body, actions, onclose }: {
		title: string;
		lines?: string[];
		height?: number;
		dots?: Snippet;
		/** Between the words and the buttons, such as the spots of a list. */
		body?: Snippet;
		actions?: Snippet;
		onclose: () => void;
	} = $props();

	function leave(event: KeyboardEvent): void {
		if (event.key !== 'Escape' || event.defaultPrevented) return;
		event.preventDefault();
		event.stopPropagation();
		onclose();
	}
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section class="street-card" aria-label={title} bind:offsetHeight={height} onkeydown={leave}>
	<div class="street-card__head">
		<div class="street-card__words">
			<h3>{title}</h3>
			{#each lines.filter(Boolean) as line, at (at)}<p>{line}</p>{/each}
		</div>
		{@render dots?.()}
		<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('street_map.close')} onclick={onclose}><Icon name="x" size={16} /></button>
	</div>
	{@render body?.()}
	{#if actions}<div class="street-card__actions">{@render actions()}</div>{/if}
</section>

<style>
	.street-card {
		position: absolute;
		inset-block-end: 12px;
		inset-inline-start: 12px;
		z-index: 3;
		display: grid;
		gap: 12px;
		box-sizing: border-box;
		width: min(360px, calc(100% - 24px));
		max-height: 60%;
		padding: 14px;
		overflow: auto;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-bg);
		box-shadow: var(--w-shadow);
	}
	.street-card__head {
		display: flex;
		align-items: flex-start;
		gap: 4px;
	}
	.street-card__words {
		flex: 1;
		min-width: 0;
		/* The name is there to be copied. */
		user-select: text;
	}
	h3 {
		margin: 0;
		font: var(--w-t-subhead);
		overflow-wrap: anywhere;
	}
	p {
		margin: 2px 0 0;
		color: var(--w-mute);
		font: var(--w-t-small);
		overflow-wrap: anywhere;
	}
	.street-card__actions {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
	}
</style>
