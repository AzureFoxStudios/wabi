<script lang="ts">
	/**
	 * The wiki's page tree (design contract §8.7): the PAGES kicker with the one "New page"
	 * action, a chrome search field, and 32px rows (44px on touch) in the sidebar's selection
	 * grammar. No page glyph and no NEW badge: a row is its title, with a chevron only on pages
	 * that have sub-pages. Under the pointer a row also offers "+", a new page under it; without a
	 * pointer the page's ⋯ menu and "Parent page" while writing do the same. A search puts its
	 * results, best first and each with the passage it was found in, in the tree's place.
	 *
	 * Keyboard and assistive tech follow the WAI-ARIA tree pattern: role=tree with treeitems that
	 * carry aria-level, aria-expanded (parents) and aria-selected; one tab stop (roving tabindex);
	 * ↑/↓ move, → opens or steps into a parent, ← closes or steps out to the parent, Home/End,
	 * Enter or Space open the page, and typing a letter jumps to the next title that starts with it.
	 */
	import type { WikiPage } from '$lib/wikiStore';
	import { buildWikiTree, searchWikiPages, sortWikiPages, wikiHighlights, type WikiTreeNode } from '$lib/wikiHelpers';
	import { _ } from '$lib/i18n';
	import Icon from './ui/Icon.svelte';
	import Skeleton from './ui/Skeleton.svelte';
	import { thing, type Thing } from '$lib/context-menu/thing';
	import ThingDots from '$lib/context-menu/ThingDots.svelte';
	import { openHere } from '$lib/context-menu/thingLinks';

	export let pages: WikiPage[] = [];
	export let activePageId: string | null = null;
	export let onSelect: (page: WikiPage) => void = () => {};
	export let onNewChild: ((parent: WikiPage | null) => void) | undefined = undefined;
	export let searchQuery = '';
	export let onSearch: ((q: string) => void) | undefined = undefined;
	export let emptyStateLabel: string | null = null;
	/** A page's menu and its address. */
	export let pageThing: ((page: WikiPage) => Thing) | undefined = undefined;
	export let pageHref: (page: WikiPage) => string | undefined = () => undefined;
	/** Pages are still loading: skeleton rows instead of an empty tree. */
	export let loading = false;
	/** In the companion panel "New page" steps back to a quiet button (§2.4: the page owns the primary). */
	export let quiet = false;
	/** While a page is being written or saved, starting another one waits. */
	export let newPageDisabled = false;
	/** Distinguishes the center and panel instances' element ids. */
	export let idPrefix = 'wiki';

	let collapsed = new Set<string>();
	let focusId: string | null = null;
	let treeEl: HTMLUListElement | null = null;
	let typeahead = '';
	let typeaheadTimer: ReturnType<typeof setTimeout> | undefined;

	$: visiblePages = sortWikiPages(pages);
	$: tree = buildWikiTree(visiblePages);
	$: normalizedQuery = searchQuery.trim().toLocaleLowerCase();
	$: results = searchWikiPages(visiblePages, normalizedQuery);
	$: byId = new Map(visiblePages.map(page => [page.pageId, page]));
	$: if (activePageId) expandAncestors(activePageId);
	// The one tab stop: the focused row if it is still shown, else the open page, else the first row.
	$: shownIds = flatten(tree, collapsed);
	$: tabStop = focusId && shownIds.includes(focusId) ? focusId : activePageId && shownIds.includes(activePageId) ? activePageId : (shownIds[0] ?? null);
	$: headingId = `${idPrefix}-pages-heading`;

	function flatten(nodes: WikiTreeNode[], closed: Set<string>): string[] {
		return nodes.flatMap((node) => [node.page.pageId, ...(closed.has(node.page.pageId) ? [] : flatten(node.children, closed))]);
	}

	function expandAncestors(pageId: string) {
		const seen = new Set<string>();
		let page = visiblePages.find((candidate) => candidate.pageId === pageId);
		let changed = false;
		while (page?.parentPageId && !seen.has(page.parentPageId)) {
			seen.add(page.parentPageId);
			if (collapsed.delete(page.parentPageId)) changed = true;
			page = visiblePages.find((candidate) => candidate.pageId === page?.parentPageId);
		}
		if (changed) collapsed = collapsed;
	}

	function setOpen(pageId: string, open: boolean) {
		if (open) collapsed.delete(pageId);
		else collapsed.add(pageId);
		collapsed = collapsed;
	}

	function nodeById(nodes: WikiTreeNode[], pageId: string): WikiTreeNode | null {
		for (const node of nodes) {
			if (node.page.pageId === pageId) return node;
			const inner = nodeById(node.children, pageId);
			if (inner) return inner;
		}
		return null;
	}

	function focusRow(pageId: string | null | undefined) {
		if (!pageId || !treeEl) return;
		focusId = pageId;
		const row = [...treeEl.querySelectorAll<HTMLElement>('[role="treeitem"]')].find((item) => item.dataset.pageId === pageId);
		row?.focus();
	}

	function handleTreeKey(event: KeyboardEvent) {
		const item = (event.target as HTMLElement | null)?.closest<HTMLElement>('[role="treeitem"]');
		const pageId = item?.dataset.pageId;
		if (!pageId) return;
		const node = nodeById(tree, pageId);
		if (!node) return;
		const index = shownIds.indexOf(pageId);
		const parent = node.children.length > 0;
		const open = parent && !collapsed.has(pageId);
		switch (event.key) {
			case 'ArrowDown':
				focusRow(shownIds[index + 1]);
				break;
			case 'ArrowUp':
				focusRow(shownIds[index - 1]);
				break;
			case 'Home':
				focusRow(shownIds[0]);
				break;
			case 'End':
				focusRow(shownIds[shownIds.length - 1]);
				break;
			case 'ArrowRight':
				if (parent && !open) setOpen(pageId, true);
				else if (open) focusRow(node.children[0]?.page.pageId);
				break;
			case 'ArrowLeft':
				if (open) setOpen(pageId, false);
				else focusRow(item?.parentElement?.closest<HTMLElement>('[role="treeitem"]')?.dataset.pageId);
				break;
			case 'Enter':
			case ' ':
				onSelect(node.page);
				break;
			default:
				if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && /\S/.test(event.key)) {
					runTypeahead(event.key, index);
					break;
				}
				return;
		}
		event.preventDefault();
		event.stopPropagation();
	}

	function runTypeahead(char: string, from: number) {
		if (typeaheadTimer) clearTimeout(typeaheadTimer);
		typeahead += char.toLocaleLowerCase();
		typeaheadTimer = setTimeout(() => (typeahead = ''), 600);
		const start = typeahead.length === 1 ? from + 1 : Math.max(from, 0);
		for (let step = 0; step < shownIds.length; step += 1) {
			const id = shownIds[(start + step) % shownIds.length];
			const title = visiblePages.find((page) => page.pageId === id)?.title ?? '';
			if (title.toLocaleLowerCase().startsWith(typeahead)) {
				focusRow(id);
				return;
			}
		}
	}

	function clearSearch() {
		searchQuery = '';
		onSearch?.('');
	}
</script>

{#snippet highlighted(text: string)}
	{#each wikiHighlights(text, normalizedQuery) as part}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}
{/snippet}

{#snippet renderNode(node: WikiTreeNode, level: number)}
	{@const pageId = node.page.pageId}
	{@const parent = node.children.length > 0}
	{@const open = parent && !collapsed.has(pageId)}
	{@const active = pageId === activePageId}
	{@const itself = pageThing?.(node.page) ?? null}
	<!-- The row is the treeitem; its sub-pages are its group. The chevron is a pointer target for
	     open/close only; the keys above do the same from the row. -->
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<li
		role="treeitem"
		class="wiki-tree-item"
		class:active
		data-page-id={pageId}
		aria-level={level}
		aria-selected={active}
		aria-current={active ? 'page' : undefined}
		aria-expanded={parent ? open : undefined}
		aria-label={node.page.title}
		tabindex={pageId === tabStop ? 0 : -1}
		use:thing={itself}
		on:click|stopPropagation={() => {
			focusId = pageId;
			onSelect(node.page);
		}}
		on:focus|self={() => (focusId = pageId)}
	>
		<span class="wiki-tree-row" style="--wiki-tree-level: {level - 1}" title={node.page.title}>
			{#if parent}
				<!-- svelte-ignore a11y_no_static_element_interactions -->
				<span
					class="wiki-tree-chevron"
					class:open
					aria-hidden="true"
					on:click|stopPropagation={() => setOpen(pageId, !open)}
				><Icon name="chevRight" size={14} /></span>
			{:else}
				<span class="wiki-tree-chevron wiki-tree-chevron--leaf" aria-hidden="true"></span>
			{/if}
			<!-- The row opens the page; the link is there for a new tab. -->
			<a class="wiki-tree-title" href={pageHref(node.page)} data-thing-link tabindex="-1" on:click={(event) => openHere(event, () => {})}>{node.page.title}</a>
			{#if onNewChild && !newPageDisabled}
				<!-- svelte-ignore a11y_no_static_element_interactions -->
				<span
					class="wiki-tree-add"
					aria-hidden="true"
					title={$_('wiki.new_page_under', { values: { title: node.page.title } })}
					on:click|stopPropagation={() => onNewChild?.(node.page)}
				><Icon name="plus" size={14} /></span>
			{/if}
			{#if itself}<ThingDots thing={itself} over />{/if}
		</span>
		{#if open}
			<ul role="group" class="wiki-tree-group">
				{#each node.children as child (child.page.pageId)}
					{@render renderNode(child, level + 1)}
				{/each}
			</ul>
		{/if}
	</li>
{/snippet}

<div class="wiki-tree-pane" class:quiet>
	<div class="wiki-tree-head">
		<p class="w-kicker wiki-tree-kicker" id={headingId}>{$_('wiki.pages')}</p>
		{#if !loading && visiblePages.length > 0}<span class="w-count wiki-tree-count">{visiblePages.length}</span>{/if}
		{#if onNewChild}
			<button
				type="button"
				class="w-btn wiki-tree-new"
				class:w-btn--primary={!quiet}
				class:w-btn--quiet={quiet}
				disabled={newPageDisabled}
				on:click={() => onNewChild?.(null)}
			><Icon name="plus" size={16} />{$_('wiki.new_page')}</button>
		{/if}
	</div>
	{#if onSearch}
		<label class="w-field w-field--chrome wiki-tree-search">
			<Icon name="search" size={16} />
			<input
				type="search" maxlength="200"
				placeholder={$_('wiki.search_pages')}
				aria-label={$_('wiki.search_pages')}
				bind:value={searchQuery}
				on:input={(event) => onSearch?.(event.currentTarget.value)}
				on:keydown={(event) => {
					if (event.key === 'Enter' && results.length && !event.isComposing) {
						event.preventDefault();
						onSelect(results[0].page);
					}
					if (event.key === 'Escape' && searchQuery) {
						event.preventDefault();
						event.stopPropagation();
						clearSearch();
					}
				}}
			/>
		</label>
	{/if}
	{#if loading && visiblePages.length === 0}
		<Skeleton variant="row" rows={4} label="Loading pages" class="wiki-tree-skeleton" />
	{:else if normalizedQuery && results.length}
		<p class="wiki-results-meta" role="status">{$_('wiki.match_count', { values: { count: results.length } })}</p>
		<ul class="wiki-results">
			{#each results as result (result.page.pageId)}
				{@const parent = byId.get(result.page.parentPageId)}
				{@const itself = pageThing?.(result.page) ?? null}
				<li use:thing={itself}>
					<a href={pageHref(result.page)} tabindex="0" data-thing-link aria-current={activePageId === result.page.pageId ? 'page' : undefined} on:click={(event) => openHere(event, () => onSelect(result.page))}>
						{#if parent}<span class="wiki-result-parent">{parent.title}</span>{/if}
						<span class="wiki-result-title">{@render highlighted(result.page.title)}</span>
						{#if result.excerpt}<span class="wiki-result-excerpt">{@render highlighted(result.excerpt)}</span>{/if}
					</a>
					{#if itself}<ThingDots thing={itself} over />{/if}
				</li>
			{/each}
		</ul>
	{:else if normalizedQuery || tree.length === 0}
		<!-- A wiki with no pages, or one that failed to load, is said once, by the reading pane
		     (its EmptyState or Notice); the tree only answers its own search. -->
		{#if normalizedQuery || emptyStateLabel}
			<div class="wiki-tree-empty">
				<p role="status">{emptyStateLabel ?? $_('wiki.no_matches', { values: { query: searchQuery.trim() } })}</p>
				{#if normalizedQuery && !emptyStateLabel}<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={clearSearch}>{$_('wiki.clear_search')}</button>{/if}
			</div>
		{/if}
	{:else}
		<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
		<ul class="wiki-tree-list" role="tree" aria-labelledby={headingId} bind:this={treeEl} on:keydown={handleTreeKey}>
			{#each tree as node (node.page.pageId)}
				{@render renderNode(node, 1)}
			{/each}
		</ul>
	{/if}
</div>
