<script lang="ts">
	/** The labels of one thread, to read. */
	import { labelColor } from '$lib/forumLabels';
	import { inkFor } from '$lib/theme/identity';

	export let labels: string[];
	export let max = Infinity;
</script>

{#each labels.slice(0, max) as label (label.toLowerCase())}
	<span class="forum-tag"><span class="forum-label-dot" style={$inkFor(labelColor(label))} aria-hidden="true"></span>{label}</span>
{/each}
{#if labels.length > max}<span class="forum-tag" title={labels.slice(max).join(', ')}>+{labels.length - max}</span>{/if}
