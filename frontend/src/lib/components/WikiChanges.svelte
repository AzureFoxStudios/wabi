<script lang="ts">
	import { _ } from '$lib/i18n';
	import { pieceLines } from '$lib/hiddenWords';
	import { wikiChanges, type WikiChange } from '$lib/wikiEvidence';
	import type { WikiPage } from '$lib/wikiStore';
	import { opensHidden } from './message/spoilerClick';

	type Version = Pick<WikiPage, 'title' | 'body'>;
	let { before, after, label }: { before: Version; after: Version; label: string } = $props();
	let diff = $derived(wikiChanges(before.body, after.body));
	/** Every line of both versions, cut where hidden words begin and end: they have a cover here too, and other words get a new one. */
	let lines = $derived({ removed: pieceLines(before.body), added: pieceLines(after.body) });
</script>

{#snippet words(change: WikiChange)}{#each lines[change.kind][change.line - 1] as part, index (`${index} ${part}`)}{#if index % 2}<span class="spoiler" data-spoiler="true">{part}</span>{:else}{part}{/if}{/each}{/snippet}

<section class="wiki-changes" aria-label={label} use:opensHidden={{ label: $_('gallery.show_spoiler') }}>
	<h2 class="w-kicker">{label}</h2>
	{#if before.title !== after.title}
		<p class="removed"><span>{$_('wiki.removed')}</span><del>{before.title}</del></p>
		<p class="added"><span>{$_('wiki.added')}</span><ins>{after.title}</ins></p>
	{/if}
	{#each diff.changes as change}
		<p class={change.kind}>
			<span>{change.kind === 'added' ? $_('wiki.added') : $_('wiki.removed')} · {change.line}</span>
			{#if change.kind === 'added'}<ins>{@render words(change)}</ins>{:else}<del>{@render words(change)}</del>{/if}
		</p>
	{/each}
	{#if !diff.changes.length && before.title === after.title}
		<p>{$_('wiki.same_text')}</p>
	{:else if diff.limited}
		<p>{$_('wiki.diff_limited')}</p>
	{/if}
</section>
