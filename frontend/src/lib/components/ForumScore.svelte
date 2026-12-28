<script lang="ts">
	/** A writer's score beside their name; pressing it says what it is made of. */
	import { _ } from '$lib/i18n';
	import type { ForumStanding } from '$lib/forumExtras';
	import Icon from './ui/Icon.svelte';

	export let standing: ForumStanding | undefined;
	export let name: string;
	let open = false;
</script>

{#if standing && (standing.score > 0 || standing.awards > 0)}
	<button type="button" class="forum-standing" aria-expanded={open} aria-label={$_('forum_awards.standing', { values: { name, score: standing.score, awards: standing.awards } })} on:click={() => (open = !open)}>
		<Icon name="star" size={12} />{standing.score}{#if standing.awards > 0}<span class="forum-standing-awards"><Icon name="award" size={12} />{standing.awards}</span>{/if}
	</button>
	{#if open}
		<span class="forum-standing-detail">{$_('forum_awards.made_of', { values: { name, useful: standing.useful, solved: standing.solved, awards: standing.awards } })}</span>
	{/if}
{/if}
