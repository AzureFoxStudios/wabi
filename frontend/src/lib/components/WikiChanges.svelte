<script lang="ts">
	import { _ } from '$lib/i18n';
	import { wikiChanges } from '$lib/wikiEvidence';
	import type { WikiPage } from '$lib/wikiStore';

	type Version = Pick<WikiPage, 'title' | 'body'>;
	let { before, after, label }: { before: Version; after: Version; label: string } = $props();
	let diff = $derived(wikiChanges(before.body, after.body));
</script>

<section class="wiki-changes" aria-label={label}>
	<h2 class="w-kicker">{label}</h2>
	{#if before.title !== after.title}
		<p class="removed"><span>{$_('wiki.removed')}</span><del>{before.title}</del></p>
		<p class="added"><span>{$_('wiki.added')}</span><ins>{after.title}</ins></p>
	{/if}
	{#each diff.changes as change}
		<p class={change.kind}>
			<span>{change.kind === 'added' ? $_('wiki.added') : $_('wiki.removed')} · {change.line}</span>
			{#if change.kind === 'added'}<ins>{change.text}</ins>{:else}<del>{change.text}</del>{/if}
		</p>
	{/each}
	{#if !diff.changes.length && before.title === after.title}
		<p>{$_('wiki.same_text')}</p>
	{:else if diff.limited}
		<p>{$_('wiki.diff_limited')}</p>
	{/if}
</section>
