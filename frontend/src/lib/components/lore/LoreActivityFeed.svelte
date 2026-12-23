<script lang="ts">
	import { _ } from '$lib/i18n';
	import type { LoreRevision } from '$lib/api/lore';
	import { revisionAuthor } from '$lib/lore/revisionAuthor';
	import { revisionDays } from '$lib/lore/revisionDays';
	import { revisionSummary } from '$lib/lore/workspacePresentation';

	let { revisions }: { revisions: LoreRevision[] } = $props();

	const days = $derived(revisionDays(revisions));
</script>

{#each days as day (day.key)}
	<section>
		<h3 class="w-kicker">{day.label}</h3>
		<ol>
			{#each day.rows as { revision, time } (revision.hash)}
				<li><time>{time}</time><span class="what">{revisionSummary(revision.message).title}</span><span class="who">{$revisionAuthor(revision)}</span></li>
			{/each}
		</ol>
	</section>
{:else}<p>{$_('lore_history.no_revisions')}</p>{/each}

<style>
	section { margin-top: 24px; }
	h3 { margin: 0 0 6px; }
	ol { margin: 0; padding: 0; list-style: none; }
	li { display: grid; grid-template-columns: 5.5rem minmax(0, 1fr) auto; align-items: baseline; gap: 12px; padding: 8px 0; border-top: var(--w-bw) solid var(--w-line); font: var(--w-t-ui); }
	time { color: var(--w-faint); font: var(--w-t-mono); font-variant-numeric: tabular-nums; }
	.what { overflow-wrap: anywhere; }
	.who, p { color: var(--w-mute); font: var(--w-t-small); }
	@container (max-width: 560px) {
		li { grid-template-columns: minmax(0, 1fr) auto; }
		.what { grid-column: 1 / -1; grid-row: 1; }
	}
</style>
