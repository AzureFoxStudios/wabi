<script lang="ts">
	/** The poll of a message on its own, where the message is cut short or said in a few words: in a long one, a post, the tray. */
	import { pollBlock } from './block';
	import { pollCards, type PollPlace } from './show';

	let { source, place, id }: { source: string; place: Omit<PollPlace, 'html'>; id?: string } = $props();
	const html = $derived(pollBlock('poll', source) || '');
</script>

{#if html}<div class="poll-under" {id} use:pollCards={{ ...place, html }}>{@html html}</div>{/if}

<style>
	.poll-under { width: 100%; text-align: start; }
</style>
