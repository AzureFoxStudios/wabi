<script lang="ts">
	/**
	 * Where a wiki page leads on to (design contract §8.7): the pages under it, the one before and
	 * the one after in the order of the tree, and the pages that link here. Each only when there is one.
	 */
	import { _ } from '$lib/i18n';
	import { wikiBacklinks, wikiChildPages, wikiLead, wikiNeighbours } from '$lib/wikiHelpers';
	import type { WikiPage } from '$lib/wikiStore';
	import Icon from './ui/Icon.svelte';
	import { thing, type Thing } from '$lib/context-menu/thing';

	interface Props {
		pages: WikiPage[];
		page: WikiPage;
		onopen: (page: WikiPage) => void;
		pageThing: (page: WikiPage) => Thing;
	}
	let { pages, page, onopen, pageThing }: Props = $props();

	const children = $derived(wikiChildPages(pages, page.pageId).filter((child) => child.pageId !== page.pageId));
	const neighbours = $derived(wikiNeighbours(pages, page.pageId));
	const backlinks = $derived(wikiBacklinks(pages, page.pageId));
</script>

{#if children.length}
	<nav class="wiki-end" aria-label={$_('wiki.subpages')}>
		<p class="w-kicker">{$_('wiki.subpages')}</p>
		<ul class="wiki-start-list">
			{#each children as child (child.pageId)}
				{@const lead = wikiLead(child.body, 110)}
				<li><button type="button" class="wiki-start-row wiki-end-row" use:thing={pageThing(child)} onclick={() => onopen(child)}><span class="wiki-start-row-title">{child.title}</span>{#if lead}<span class="wiki-end-lead">{lead}</span>{/if}</button></li>
			{/each}
		</ul>
	</nav>
{/if}
{#if backlinks.length}
	<aside class="wiki-end wiki-backlinks" aria-label={$_('wiki.linked_from')}>
		<p class="w-kicker">{$_('wiki.linked_from')}</p>
		<ul>
			{#each backlinks as from (from.pageId)}
				<li><button type="button" class="wiki-backlink" use:thing={pageThing(from)} onclick={() => onopen(from)}>{from.title}</button></li>
			{/each}
		</ul>
	</aside>
{/if}
{#if neighbours.previous || neighbours.next}
	<nav class="wiki-turn" aria-label={$_('wiki.reading_order')}>
		{#if neighbours.previous}
			{@const previous = neighbours.previous}
			<button type="button" class="wiki-turn-page" onclick={() => onopen(previous)}>
				<span class="wiki-turn-word"><Icon name="arrowLeft" size={14} />{$_('wiki.previous')}</span>
				<span class="wiki-turn-title">{previous.title}</span>
			</button>
		{/if}
		{#if neighbours.next}
			{@const next = neighbours.next}
			<button type="button" class="wiki-turn-page wiki-turn-page--next" onclick={() => onopen(next)}>
				<span class="wiki-turn-word">{$_('wiki.next')}<Icon name="arrowRight" size={14} /></span>
				<span class="wiki-turn-title">{next.title}</span>
			</button>
		{/if}
	</nav>
{/if}
