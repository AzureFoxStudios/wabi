<!-- A group of rows behind its name (> closed, v open). What is inside stays mounted, so edits there are kept. -->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import Icon from '../ui/Icon.svelte';
	import { onReveal } from './settingsParts';

	let {
		id,
		label,
		state: summary = '',
		open = $bindable(false),
		forced = false,
		children
	}: {
		id: string;
		label: string;
		/** Said at the end of the row: how many, or how many are on. */
		state?: string;
		open?: boolean;
		/** Held open while a search or filter is on, so what it found shows. */
		forced?: boolean;
		children: Snippet;
	} = $props();
	const shown = $derived(open || forced);
</script>

<div class="settings-fold" use:onReveal={() => (open = true)}>
	<button type="button" class="w-disclosure" aria-expanded={shown} aria-controls={id} disabled={forced} onclick={() => (open = !open)}>
		<Icon name="chevRight" size={16} />
		{label}
		{#if summary}<span class="settings-disclosure__state">{summary}</span>{/if}
	</button>
	<div class="w-disclosure__body settings-disclosure__body" {id} hidden={!shown}>{@render children()}</div>
</div>
