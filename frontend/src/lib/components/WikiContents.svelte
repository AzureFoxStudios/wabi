<script lang="ts">
	/**
	 * The wiki's front page (design contract §8.7): a table of contents, not a launcher. Every
	 * top-level page with its first words and the pages under it; beside it, where the pane has a
	 * margin, what changed lately and the titles pages link to that nobody has written yet.
	 */
	import type { Snippet } from 'svelte';
	import { _ } from '$lib/i18n';
	import { buildWikiTree, sortWikiPages, wikiLead, wikiWantedPages, type WikiWantedPage } from '$lib/wikiHelpers';
	import type { WikiPage } from '$lib/wikiStore';
	import { thing, type Thing } from '$lib/context-menu/thing';

	interface Props {
		pages: WikiPage[];
		titleId: string;
		/** The page's h1; the wiki owns it, because focus returns to it. */
		heading: Snippet;
		formatTime: (micros: number) => string;
		onopen: (page: WikiPage) => void;
		pageThing: (page: WikiPage) => Thing;
		/** Starts a page that others already link to; left out for people who cannot write here. */
		onwrite?: (wanted: WikiWantedPage) => void;
	}
	let { pages, titleId, heading, formatTime, onopen, onwrite, pageThing }: Props = $props();

	/** Sub-pages named under their page before "3 more", which opens the page that lists them all. */
	const CHILDREN = 8;
	const RECENT = 6;
	const WANTED = 6;

	const live = $derived(sortWikiPages(pages));
	const contents = $derived(buildWikiTree(live));
	const recent = $derived([...live].sort((a, b) => b.updatedAtMicros - a.updatedAtMicros).slice(0, RECENT));
	// In a wiki of a few pages the contents already say all of it.
	const showsRecent = $derived(live.length > 3);
	const wanted = $derived(onwrite ? wikiWantedPages(live).slice(0, WANTED) : []);
</script>

<section class="wiki-article wiki-start" aria-labelledby={titleId}>
	{@render heading()}
	<p class="wiki-start-hint">{$_('wiki.page_count', { values: { count: live.length } })}{#if recent[0]}{' · '}{$_('wiki.updated')} {formatTime(recent[0].updatedAtMicros)}{/if}</p>
	<ul class="wiki-contents">
		{#each contents as { page, children } (page.pageId)}
			{@const lead = wikiLead(page.body)}
			<li class="wiki-contents-item">
				<button type="button" class="wiki-contents-page" use:thing={pageThing(page)} onclick={() => onopen(page)}>
					<span class="wiki-contents-title">{page.title}</span>
					{#if lead}<span class="wiki-contents-lead">{lead}</span>{/if}
				</button>
				{#if children.length}
					<ul class="wiki-contents-children">
						{#each children.slice(0, CHILDREN) as child (child.page.pageId)}
							<li><button type="button" class="wiki-contents-child" use:thing={pageThing(child.page)} onclick={() => onopen(child.page)}>{child.page.title}</button></li>
						{/each}
						{#if children.length > CHILDREN}
							<li><button type="button" class="wiki-contents-child wiki-contents-more" onclick={() => onopen(page)}>{$_('wiki.more_pages', { values: { count: children.length - CHILDREN } })}</button></li>
						{/if}
					</ul>
				{/if}
			</li>
		{/each}
	</ul>
</section>
{#if showsRecent || wanted.length}
	<aside class="wiki-start-aside" aria-labelledby={titleId}>
		{#if showsRecent}
			<p class="w-kicker wiki-start-kicker">{$_('wiki.recently_updated')}</p>
			<ul class="wiki-start-list">
				{#each recent as page (page.pageId)}
					<li><button type="button" class="wiki-start-row" use:thing={pageThing(page)} onclick={() => onopen(page)}><span class="wiki-start-row-title">{page.title}</span><span class="wiki-start-time">{formatTime(page.updatedAtMicros)}</span></button></li>
				{/each}
			</ul>
		{/if}
		{#if wanted.length}
			<p class="w-kicker wiki-start-kicker">{$_('wiki.not_written')}</p>
			<ul class="wiki-start-list">
				{#each wanted as one (one.title)}
					<li><button type="button" class="wiki-start-row wiki-start-row--wanted" title={$_('wiki.missing_link_write')} onclick={() => onwrite?.(one)}><span class="wiki-start-row-title">{one.title}</span><span class="wiki-start-from">{$_('wiki.linked_from')} {one.from.map((page) => page.title).join(', ')}</span></button></li>
				{/each}
			</ul>
		{/if}
	</aside>
{/if}
